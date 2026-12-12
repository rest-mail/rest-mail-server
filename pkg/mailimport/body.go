package mailimport

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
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
	raw    []byte
	head   []byte
	length int64
	reader io.Reader
}

// NewBody encodes message as Post sends it. message.RawMessage is the source octets;
// the JSON it yields is what json.Marshal(message) yields, apart from field order.
func NewBody(message Message) (*Body, error) {
	raw := message.RawMessage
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
	if int64(len(raw)) > (math.MaxInt64-int64(len(head))-2)/4*3 {
		return nil, errors.New("message too large to encode")
	}
	b := &Body{raw: raw, head: head, length: int64(len(head)) + (int64(len(raw))+2)/3*4 + int64(len(`"}`))}
	b.reader = b.open()
	return b, nil
}

func (b *Body) open() io.Reader {
	return io.MultiReader(bytes.NewReader(b.head), &base64Reader{src: bytes.NewReader(b.raw)}, bytes.NewReader([]byte(`"}`)))
}

func (b *Body) Read(p []byte) (int, error) { return b.reader.Read(p) }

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
