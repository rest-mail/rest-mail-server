package mailimport

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
)

// chunk is the octets of source read per step: a multiple of 3, so every step but the last
// encodes to base64 without padding.
const chunk = 3 * 4096

// Body is the JSON body of an import, written as it is read: the message's small fields,
// then raw_message in base64 straight from the message's octets, so that no second,
// encoded copy of the message is ever held (#2107). Its length is known before the first
// octet is read, and Clone answers a new body at the start for a request that is sent again.
type Body struct {
	source Source
	head   []byte
	length int64
	reader io.Reader
	// encoder is the current read's, so Close can reach its source.
	encoder *base64Reader
}

// NewBody encodes message as Post sends it. message.RawMessage is the source octets;
// the JSON it yields is what json.Marshal(message) yields, apart from field order.
func NewBody(message Message) (*Body, error) {
	return NewBodySource(message, BytesSource(message.RawMessage))
}

// Source is a message's octets that can be read again, from the start, as often as a send is
// repeated, so that the message is never held whole (#2107). Open is not called until the
// octets are read, and the reader it answers is closed when they have been read.
type Source struct {
	Size int64
	Open func() (io.ReadCloser, error)
}

// BytesSource is a Source over octets already in memory.
func BytesSource(raw []byte) Source {
	return Source{Size: int64(len(raw)), Open: func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(raw)), nil }}
}

// NewBodySource is NewBody for a message whose octets are read from source, and not from
// message.RawMessage, which it ignores.
func NewBodySource(message Message, source Source) (*Body, error) {
	if source.Open == nil || source.Size < 0 {
		return nil, errors.New("message source is not readable")
	}
	message.RawMessage = nil
	whole, err := json.Marshal(message)
	if err != nil {
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(whole, &fields); err != nil {
		return nil, err
	}
	delete(fields, "raw_message")
	head, err := json.Marshal(fields)
	if err != nil {
		return nil, err
	}
	head = bytes.TrimSuffix(head, []byte("}"))
	if len(fields) != 0 {
		head = append(head, ',')
	}
	head = append(head, `"raw_message":"`...)
	if source.Size > (math.MaxInt64-int64(len(head))-2)/4*3 {
		return nil, errors.New("message too large to encode")
	}
	b := &Body{source: source, head: head, length: int64(len(head)) + (source.Size+2)/3*4 + int64(len(`"}`))}
	b.reader = b.open()
	return b, nil
}

func (b *Body) open() io.Reader {
	b.encoder = &base64Reader{src: &sourceReader{source: b.source}}
	return io.MultiReader(bytes.NewReader(b.head), b.encoder, bytes.NewReader([]byte(`"}`)))
}

func (b *Body) Read(p []byte) (int, error) { return b.reader.Read(p) }

// Close releases the source if the body was dropped part way through.
func (b *Body) Close() error { return b.encoder.src.(*sourceReader).close() }

// Len is the exact number of octets the body is, for the request's Content-Length.
func (b *Body) Len() int64 { return b.length }

// Clone is the same body again, from its start.
func (b *Body) Clone() *Body {
	c := *b
	c.reader = c.open()
	return &c
}

// base64Reader reads src as standard padded base64, a chunk at a time.
type base64Reader struct {
	src io.Reader
	in  [chunk]byte
	out []byte
	buf [chunk / 3 * 4]byte
	err error
}

func (r *base64Reader) Read(p []byte) (int, error) {
	for len(r.out) == 0 {
		if r.err != nil {
			return 0, r.err
		}
		n, err := io.ReadFull(r.src, r.in[:])
		if err == io.ErrUnexpectedEOF || err == io.EOF {
			err = io.EOF
		}
		if err != nil {
			r.err = err
		}
		base64.StdEncoding.Encode(r.buf[:], r.in[:n])
		r.out = r.buf[:base64.StdEncoding.EncodedLen(n)]
	}
	n := copy(p, r.out)
	r.out = r.out[n:]
	return n, nil
}

// sourceReader reads a Source from its first octet, opening it on the first read, and fails
// if it holds other than Size octets, because the body's length was promised before them.
type sourceReader struct {
	source Source
	rc     io.ReadCloser
	read   int64
	done   bool
}

func (r *sourceReader) Read(p []byte) (int, error) {
	if r.done {
		return 0, io.EOF
	}
	if r.rc == nil {
		rc, err := r.source.Open()
		if err != nil {
			return 0, fmt.Errorf("could not read the message source: %w", err)
		}
		r.rc = rc
	}
	n, err := r.rc.Read(p)
	r.read += int64(n)
	if r.read > r.source.Size {
		_ = r.close()
		return n, errors.New("the message source grew while it was read")
	}
	if err == io.EOF {
		if r.read != r.source.Size {
			_ = r.close()
			return n, errors.New("the message source shrank while it was read")
		}
		if cerr := r.close(); cerr != nil {
			return n, cerr
		}
		return n, io.EOF
	}
	if err != nil {
		_ = r.close()
	}
	return n, err
}

func (r *sourceReader) close() error {
	r.done = true
	if r.rc == nil {
		return nil
	}
	rc := r.rc
	r.rc = nil
	return rc.Close()
}
