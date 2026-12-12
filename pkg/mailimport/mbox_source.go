package mailimport

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	rmail "github.com/rest-mail/rest-mail-server/internal/mail"
	"io"
	"net/mail"
	"slices"
	"strings"
	"time"
)

// SourceVisit is told of one mbox message. Its octets are not in message: RawMessage is empty,
// and octets reads them, as often as it is asked to, from the mbox file itself (#2107 AC01).
type SourceVisit func(source string, message Message, octets Source) error

// mboxChunk is the size of every buffer MboxSource reads through, so that what it holds does not
// grow with a message.
const mboxChunk = 64 << 10

// MboxSource reads a From-framed rfc4155, mboxrd or mboxo file as Mbox does and tells visit what
// Mbox would: the same folder, flags and date, and the same octets, but as a Source.
//
// The scan reads the file once and keeps, for each message, its offset and length in the file and
// the block of its header fields, never its body. A Source opens the file again and streams the
// message: it drops the From separator and the framing blank line, unescapes ">From " lines and
// leaves out the mailbox metadata fields as Mbox does, so what is sent equals what Mbox holds.
//
// open is called for the scan and again for every Source.Open.
func MboxSource(ctx context.Context, open func() (io.ReadSeekCloser, error), folder, format string, maxBytes int64, visit SourceVisit) error {
	if format != "rfc4155" && format != "mboxrd" && format != "mboxo" {
		return errors.New("mbox format must be rfc4155, mboxrd or mboxo")
	}
	if maxBytes < 1 || maxBytes > 1<<30 {
		return errors.New("message size limit must be between 1 byte and 1 GiB")
	}
	if folder == "" {
		folder = "INBOX"
	}
	if problem := rmail.FolderNameProblem(folder); problem != "" {
		return fmt.Errorf("destination folder: %s", problem)
	}
	folder = foldInbox(folder)
	file, err := open()
	if err != nil {
		return err
	}
	defer file.Close()
	r := bufio.NewReaderSize(file, mboxChunk)

	var (
		date       time.Time
		count      int
		pos        int64 // offset of the next line
		start      int64 // offset of the message's first line after its separator
		rawLen     int64 // length of the message as Mbox holds it, before framing and metadata come off
		header     []byte
		inBody     bool
		lines      int
		lastCRLF   bool
		crlf2, lf2 int64
		tail       []byte
		lineBuf    []byte
		lastBuf    []byte
	)
	reset := func() {
		start, rawLen, header, inBody, lines, lastCRLF, crlf2, lf2, tail = pos, 0, nil, false, 0, false, -1, -1, nil
	}
	flush := func() error {
		if count == 0 || date.IsZero() {
			return nil
		}
		// Remove only mbox's framing blank line, as readMbox does: from where the first
		// "\r\n\r\n" (else "\n\n") falls in the message, if something follows it.
		boundary, width := crlf2, int64(4)
		if boundary < 0 {
			boundary, width = lf2, 2
		}
		var trim int64
		if boundary >= 0 && boundary+width < rawLen {
			if bytes.HasSuffix(tail, []byte("\r\n\r\n")) {
				trim = 2
			} else if bytes.HasSuffix(tail, []byte("\n\n")) {
				trim = 1
			}
		}
		if rawLen-trim > maxBytes {
			return fmt.Errorf("mbox message %d exceeds the size limit", count)
		}
		message, err := mail.ReadMessage(bytes.NewReader(header))
		if err != nil {
			return fmt.Errorf("mbox message %d has invalid headers", count)
		}
		flags, err := mboxFlags(message.Header)
		if err != nil {
			return err
		}
		stripped := withoutMetadata(header, mboxMetadataFields)
		size := rawLen - trim - int64(len(header)-len(stripped))
		from, to := start, pos
		octets := Source{Size: size, Open: func() (io.ReadCloser, error) {
			return openMboxMessage(open, from, to, size, format)
		}}
		return visit(fmt.Sprintf("message %d", count), Message{Folder: folder, Flags: flags, InternalDate: date}, octets)
	}
	keepLine := func(first []byte) bool { return !inBody || bytes.HasPrefix(first, []byte("From ")) }
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		// The From separator is framing, not message content. Even a tiny message limit
		// needs room to read it.
		line, total, last, err := scanLine(r, max(maxBytes+2, 4096), lineBuf[:0], lastBuf[:0], keepLine)
		lineBuf, lastBuf = line, last
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if total != 0 {
			var next time.Time
			separator := false
			if bytes.HasPrefix(line, []byte("From ")) {
				next, separator = mboxDate(line)
			}
			if separator {
				if err := flush(); err != nil {
					return err
				}
				pos += total
				date = next
				count++
				reset()
			} else {
				if count == 0 || date.IsZero() {
					return errors.New("mbox must begin with a complete From separator and timestamp")
				}
				length := total
				if inBody && format != "rfc4155" && len(line) > 0 && line[0] == '>' {
					unquoted := bytes.TrimLeft(line, ">")
					if bytes.HasPrefix(unquoted, []byte("From ")) && (format == "mboxrd" || bytes.HasPrefix(line, []byte(">From "))) {
						length--
					}
				}
				blankLF, blankCRLF := bytes.Equal(line, []byte("\n")), bytes.Equal(line, []byte("\r\n"))
				if lines > 0 {
					if blankLF && lf2 < 0 {
						lf2 = rawLen - 1
					}
					if blankCRLF && lastCRLF && crlf2 < 0 {
						crlf2 = rawLen - 2
					}
				}
				if blankLF || blankCRLF {
					inBody = true
				}
				if rawLen+length > maxBytes+2 {
					return fmt.Errorf("mbox message %d exceeds the size limit", count)
				}
				if !inBody || blankLF || blankCRLF {
					header = append(header, line...)
				}
				tail = append(tail, last...)
				if len(tail) > 4 {
					tail = append(tail[:0], tail[len(tail)-4:]...)
				}
				lastCRLF = bytes.HasSuffix(last, []byte("\r\n"))
				rawLen += length
				lines++
				pos += total
			}
		}
		if errors.Is(err, io.EOF) {
			return flush()
		}
	}
}

// scanLine reads one line through r into head, and its final bytes into last: both are reused.
// It keeps the whole line when keep, asked of the line's first
// chunk, says so, and the first chunk otherwise. total is the line's whole length and last its
// final bytes, with err as ReadSlice has it at the end of the line.
func scanLine(r *bufio.Reader, limit int64, head, last []byte, keep func(first []byte) bool) ([]byte, int64, []byte, error) {
	var total int64
	kept := false
	for {
		part, rerr := r.ReadSlice('\n')
		if total+int64(len(part)) > limit {
			return head, 0, last, errors.New("mbox line exceeds the message size limit")
		}
		if total == 0 {
			kept = keep(part)
			head = append(head, part...)
		} else if kept {
			head = append(head, part...)
		}
		total += int64(len(part))
		if len(part) > 0 {
			last = append(last[:0], part[max(0, len(part)-4):]...)
		}
		if !errors.Is(rerr, bufio.ErrBufferFull) {
			return head, total, last, rerr
		}
	}
}

// openMboxMessage streams the message at [from, to) in the mbox open reopens: header fields
// without the mailbox metadata, then the body with its ">From " lines unescaped, size octets of it.
func openMboxMessage(open func() (io.ReadSeekCloser, error), from, to, size int64, format string) (io.ReadCloser, error) {
	file, err := open()
	if err != nil {
		return nil, err
	}
	if _, err := file.Seek(from, io.SeekStart); err != nil {
		_ = file.Close()
		return nil, err
	}
	stream := &mboxStream{src: bufio.NewReaderSize(io.LimitReader(file, to-from), mboxChunk), format: format, atStart: true}
	return struct {
		io.Reader
		io.Closer
	}{io.LimitReader(stream, size), file}, nil
}

// mboxStream is the message as Mbox holds it, less the framing blank line which the caller cuts
// off by length. It works a chunk of a line at a time and holds none of the message.
type mboxStream struct {
	src      *bufio.Reader
	format   string
	atStart  bool
	inBody   bool
	dropping bool
	pending  []byte
	err      error
}

func (s *mboxStream) Read(p []byte) (int, error) {
	for len(s.pending) == 0 {
		if s.err != nil {
			return 0, s.err
		}
		chunk, err := s.src.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			err = nil
		}
		s.err = err
		if len(chunk) == 0 {
			continue
		}
		start := s.atStart
		s.atStart = chunk[len(chunk)-1] == '\n'
		if !start {
			if !s.dropping {
				s.pending = chunk
			}
			continue
		}
		blank := bytes.Equal(chunk, []byte("\n")) || bytes.Equal(chunk, []byte("\r\n"))
		if !s.inBody {
			if blank {
				s.inBody, s.dropping = true, false
			} else if chunk[0] != ' ' && chunk[0] != '\t' {
				name, _, _ := bytes.Cut(chunk, []byte(":"))
				s.dropping = slices.Contains(mboxMetadataFields, strings.ToLower(string(bytes.TrimSpace(name))))
			}
		} else if s.format != "rfc4155" && chunk[0] == '>' {
			unquoted := bytes.TrimLeft(chunk, ">")
			if bytes.HasPrefix(unquoted, []byte("From ")) && (s.format == "mboxrd" || bytes.HasPrefix(chunk, []byte(">From "))) {
				chunk = chunk[1:]
			}
		}
		if !s.dropping {
			s.pending = chunk
		}
	}
	n := copy(p, s.pending)
	s.pending = s.pending[n:]
	return n, nil
}
