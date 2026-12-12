package imap

import (
	"bytes"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// edgeOctetShapes are stored sources whose line endings or last octets are not the tidy CRLF a
// message arrives with (an APPEND, an import, a generated copy): the sizes FETCH tells a client
// must still be the octets it sends (#2100 IMAP AC05, #1861). Bare LF is not a shape here because
// SMTP ingest and APPEND store it as CRLF (TestAC01IMAPAppendStreamsToTheRealImport); a bare CR is kept.
var edgeOctetShapes = []struct{ name, raw string }{
	{"CRLF throughout", "Content-Type: text/plain\r\nSubject: hi\r\n\r\nbody\r\n"},
	{"no final line break", "Content-Type: text/plain\r\nSubject: hi\r\n\r\nbody"},
	{"no final line break under an 8-bit header", "Content-Type: text/plain\r\nSubject: Grüße\r\n\r\nbody"},
	{"two lines, no final line break", "Content-Type: text/plain\r\nSubject: hi\r\n\r\none\r\ntwo"},
	{"ends in a bare CR", "Content-Type: text/plain\r\nSubject: hi\r\n\r\nbody\r"},
	{"bare CR inside CRLF text", "Content-Type: text/plain\r\nSubject: hi\r\n\r\nA\rB\r\r\nC\r\n"},
	{"bare CRs, no final line break", "Content-Type: text/plain\r\nSubject: Grüße\r\n\r\nA\rB\r\r\nC"},
	{"8-bit body, no final line break", "Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\nSubject: hi\r\n\r\ncaf\xe9\r\nno end"},
	{"empty body", "Content-Type: text/plain\r\nSubject: hi\r\n\r\n"},
	{"header only, no line break", "Content-Type: text/plain\r\nSubject: hi"},
}

var textPartSizeAndLines = regexp.MustCompile(`"(?:7BIT|8BIT|BINARY|QUOTED-PRINTABLE|BASE64)" (\d+) (\d+)`)

func lineCount(body string) int {
	n := strings.Count(body, "\r\n")
	if body != "" && !strings.HasSuffix(body, "\r\n") {
		n++
	}
	return n
}

// RFC822.SIZE, BODY[HEADER] and BODY[TEXT], a partial fetch and the single part's BODYSTRUCTURE
// size and line count are all measured on the octets BODY[] sends, whatever the stored line endings
// (CRLF, with bare CRs) and whether or not the last line is ended, in a session with UTF-8 enabled and one without.
func TestFetchSizesMatchTheOctetsSentForEdgeLineEndings(t *testing.T) {
	for _, shape := range edgeOctetShapes {
		for _, utf8 := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/utf8=%v", shape.name, utf8), func(t *testing.T) {
				c := dialStore(t, shape.raw)
				c.do("a1", "LOGIN jorg@example.test pw")
				if utf8 {
					c.do("a2", "ENABLE UTF8=ACCEPT")
				}
				c.do("a3", "SELECT INBOX")
				framing, whole := fetchedLiteral(t, c.do("a4", "FETCH 1 (RFC822.SIZE BODY.PEEK[])"))
				if want := fmt.Sprintf("RFC822.SIZE %d ", len(whole)); !strings.Contains(framing, want) {
					t.Fatalf("%q lacks %q; BODY[] sent %d octets: %q", framing, want, len(whole), whole)
				}
				_, header := fetchedLiteral(t, c.do("a5", "FETCH 1 BODY.PEEK[HEADER]"))
				_, text := fetchedLiteral(t, c.do("a6", "FETCH 1 BODY.PEEK[TEXT]"))
				if header+text != whole {
					t.Fatalf("BODY[HEADER] and BODY[TEXT] aren't BODY[]:\n%q\n%q\n%q", header, text, whole)
				}
				if len(whole) > 8 {
					_, piece := fetchedLiteral(t, c.do("a7", fmt.Sprintf("FETCH 1 BODY.PEEK[]<%d.6>", len(whole)-8)))
					if piece != whole[len(whole)-8:len(whole)-2] {
						t.Fatalf("BODY[]<%d.6> = %q, BODY[] has %q there", len(whole)-8, piece, whole[len(whole)-8:len(whole)-2])
					}
				}
				structure := c.do("a8", "FETCH 1 BODYSTRUCTURE")
				m := textPartSizeAndLines.FindStringSubmatch(structure)
				if m == nil {
					t.Fatalf("no part size in %q", structure)
				}
				size, _ := strconv.Atoi(m[1])
				lines, _ := strconv.Atoi(m[2])
				if !bytes.HasSuffix([]byte(whole), []byte(text)) {
					t.Fatal("BODY[TEXT] is not the end of BODY[]")
				}
				if size != len(text) || lines != lineCount(text) {
					t.Fatalf("BODYSTRUCTURE says %d octets and %d lines, BODY[TEXT] sent %d and %d: %q (%s)", size, lines, len(text), lineCount(text), text, structure)
				}
			})
		}
	}
}
