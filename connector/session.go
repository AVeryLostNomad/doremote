package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"log"
	"net/url"
	"runtime"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/joey/doremote/connector/platform"
)

const (
	// maxInflight bounds frames sent but not yet acknowledged by the viewer. Encoding waits for
	// a free slot instead of queueing frames, so a slow link costs frame rate, not latency;
	// the rate controller lowers the bitrate so the slots free up quickly again.
	maxInflight = 4
	// sendBuffers holds the frame being written, one queued behind it and one being encoded.
	sendBuffers = 3

	minFrameInterval = time.Second / platform.MaxFrameRate

	// Video message header: u8 kind, u8 flags, u16 width, u16 height (little-endian).
	videoHeaderLen = 6
	kindH264       = 1
	flagKeyframe   = 1

	// Screenshot message header: u8 kind, u8 0, u16 width, u16 height, u16 display width,
	// u16 display height, u32 request id (little-endian), then the JPEG.
	shotHeaderLen = 14
	kindShot      = 2
	shotMaxW      = 1920
	shotMaxH      = 1080
	// shotQueue bounds screenshot requests waiting behind the one being taken.
	shotQueue = 4

	// clipPollInterval paces checking the host clipboard's change counter.
	clipPollInterval = 500 * time.Millisecond
	// maxClipText is the largest clipboard text (UTF-8 bytes) sent to the viewer.
	maxClipText = 256 << 10
	// readLimit admits a maxClipText clipboard text from the viewer with JSON escaping.
	readLimit = 2 << 20
)

type inputMsg struct {
	T    string  `json:"t"`
	X    int     `json:"x"`
	Y    int     `json:"y"`
	B    int     `json:"b"`
	Down bool    `json:"down"`
	DX   float64 `json:"dx"`
	DY   float64 `json:"dy"`
	Code string  `json:"code"`
	Text string  `json:"text"`
	URL  string  `json:"url"`
	ID   uint32  `json:"id"`
}

func (c *client) stream(ctx context.Context, sid string, width, height int) error {
	conn, err := c.dial(ctx, "/api/connector/stream?sid="+url.QueryEscape(sid))
	if err != nil {
		return err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(readLimit)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	rc := newRateControl(width, height, time.Now())
	sess, err := platform.Start(platform.Options{Width: width, Height: height, Isolate: c.isolate(), Bitrate: rc.bitrate})
	if err != nil {
		sendJSON(ctx, conn, map[string]string{"t": "error", "message": err.Error()})
		conn.Close(websocket.StatusNormalClosure, "display setup failed")
		return err
	}
	defer sess.Close()
	defer sess.ReleaseAll()

	w, h := sess.Size()
	ready := map[string]any{"t": "ready", "width": w, "height": h, "codec": "h264",
		"os": runtime.GOOS, "caps": []string{"shot", "type", "clip", "open"}}
	if err := sendJSON(ctx, conn, ready); err != nil {
		return err
	}

	credits := make(chan struct{}, maxInflight)
	for range maxInflight {
		credits <- struct{}{}
	}
	free := make(chan []byte, sendBuffers)
	for range sendBuffers {
		free <- nil
	}
	queued := make(chan []byte, 1)
	shots := make(chan uint32, shotQueue)
	clip := newClipSync()

	const workers = 5
	errc := make(chan error, workers)
	go func() { errc <- readInput(ctx, conn, sess, credits, rc, shots, clip) }()
	go func() { errc <- encodeFrames(ctx, sess, credits, free, queued) }()
	go func() { errc <- sendFrames(ctx, conn, free, queued, rc) }()
	go func() { errc <- sendShots(ctx, conn, sess, shots) }()
	go func() { errc <- clip.watch(ctx, conn) }()
	err = <-errc
	cancel()
	conn.Close(websocket.StatusNormalClosure, "session ended")
	// All goroutines are done before ReleaseAll/Close touch the session.
	for range workers - 1 {
		<-errc
	}
	return err
}

func readInput(ctx context.Context, conn *websocket.Conn, sess platform.Session, credits chan struct{}, rc *rateControl, shots chan<- uint32, clip *clipSync) error {
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		var m inputMsg
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		switch m.T {
		case "ack":
			if bps, changed := rc.acked(time.Now()); changed {
				sess.SetBitrate(bps)
			}
			select {
			case credits <- struct{}{}:
			default:
			}
		case "keyframe":
			sess.RequestKeyframe()
		case "move":
			err = sess.MouseMove(m.X, m.Y)
		case "button":
			if err = sess.MouseMove(m.X, m.Y); err == nil {
				err = sess.MouseButton(m.B, m.Down)
			}
		case "wheel":
			err = sess.Scroll(m.DX, m.DY)
		case "key":
			err = sess.Key(m.Code, m.Down)
		case "release":
			err = sess.ReleaseAll()
		case "type":
			err = sess.TypeText(m.Text)
		case "shot":
			select {
			case shots <- m.ID:
			default:
				err = sendJSON(ctx, conn, map[string]any{"t": "shot.error", "id": m.ID, "message": "too many screenshot requests"})
			}
		case "clip":
			err = clip.set(m.Text)
		case "open":
			err = platform.OpenURL(m.URL)
		}
		if err != nil {
			log.Printf("input %s: %v", m.T, err)
		}
	}
}

// encodeFrames pulls encoded frames while the viewer has room for them and hands them to
// sendFrames, so the next frame is captured and encoded while the previous one is in transit.
func encodeFrames(ctx context.Context, sess platform.Session, credits chan struct{}, free, queued chan []byte) error {
	var last time.Time
	for {
		select {
		case <-credits:
		case <-ctx.Done():
			return ctx.Err()
		}
		if wait := time.Until(last.Add(minFrameInterval)); wait > 0 {
			select {
			case <-time.After(wait):
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		f, err := sess.NextFrame(ctx)
		if err != nil {
			return err
		}
		last = time.Now()
		var buf []byte
		select {
		case buf = <-free:
		case <-ctx.Done():
			return ctx.Err()
		}
		buf = appendVideoMessage(buf[:0], f)
		select {
		case queued <- buf:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func appendVideoMessage(buf []byte, f *platform.VideoFrame) []byte {
	var flags byte
	if f.Key {
		flags |= flagKeyframe
	}
	buf = append(buf, kindH264, flags)
	buf = binary.LittleEndian.AppendUint16(buf, uint16(f.Width))
	buf = binary.LittleEndian.AppendUint16(buf, uint16(f.Height))
	return append(buf, f.Data...)
}

func sendFrames(ctx context.Context, conn *websocket.Conn, free, queued chan []byte, rc *rateControl) error {
	for {
		var msg []byte
		select {
		case msg = <-queued:
		case <-ctx.Done():
			return ctx.Err()
		}
		rc.sent(len(msg), msg[1]&flagKeyframe != 0, time.Now())
		wctx, wcancel := context.WithTimeout(ctx, 15*time.Second)
		err := conn.Write(wctx, websocket.MessageBinary, msg)
		wcancel()
		if err != nil {
			return err
		}
		free <- msg
	}
}

// sendShots takes requested screenshots one at a time, so slow ones never hold up input.
func sendShots(ctx context.Context, conn *websocket.Conn, sess platform.Session, shots <-chan uint32) error {
	for {
		var id uint32
		select {
		case id = <-shots:
		case <-ctx.Done():
			return ctx.Err()
		}
		jpg, w, h, err := sess.Screenshot(shotMaxW, shotMaxH)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err := sendJSON(ctx, conn, map[string]any{"t": "shot.error", "id": id, "message": err.Error()}); err != nil {
				return err
			}
			continue
		}
		dw, dh := sess.Size()
		msg := make([]byte, 0, shotHeaderLen+len(jpg))
		msg = append(msg, kindShot, 0)
		msg = binary.LittleEndian.AppendUint16(msg, uint16(w))
		msg = binary.LittleEndian.AppendUint16(msg, uint16(h))
		msg = binary.LittleEndian.AppendUint16(msg, uint16(dw))
		msg = binary.LittleEndian.AppendUint16(msg, uint16(dh))
		msg = binary.LittleEndian.AppendUint32(msg, id)
		msg = append(msg, jpg...)
		wctx, wcancel := context.WithTimeout(ctx, 15*time.Second)
		err = conn.Write(wctx, websocket.MessageBinary, msg)
		wcancel()
		if err != nil {
			return err
		}
	}
}

// clipSync shares text between the host clipboard and the viewer without echoing it back.
type clipSync struct {
	mu   sync.Mutex
	text string // last text known to both sides (received from or sent to the viewer)
}

func newClipSync() *clipSync { return &clipSync{} }

// set puts text from the viewer on the host clipboard.
func (c *clipSync) set(text string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := platform.SetClipboardText(text); err != nil {
		return err
	}
	c.text = text
	return nil
}

// watch sends the host clipboard's text to the viewer whenever it changes, reading it only
// when the change counter moved. What the clipboard held before the session is not sent.
func (c *clipSync) watch(ctx context.Context, conn *websocket.Conn) error {
	seq := platform.ClipboardSeq()
	t := time.NewTicker(clipPollInterval)
	defer t.Stop()
	for {
		select {
		case <-t.C:
		case <-ctx.Done():
			return ctx.Err()
		}
		next := platform.ClipboardSeq()
		if next == seq {
			continue
		}
		seq = next
		if text, ok := c.changed(); ok {
			if err := sendJSON(ctx, conn, map[string]string{"t": "clip", "text": text}); err != nil {
				return err
			}
		}
	}
}

// changed reads the host clipboard's text after its counter moved and reports whether it is
// new to the viewer: not empty, not too large and not what set just put there.
func (c *clipSync) changed() (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	text, err := platform.ClipboardText()
	if err != nil {
		log.Printf("clipboard: %v", err)
		return "", false
	}
	if text == "" || text == c.text || len(text) > maxClipText {
		return "", false
	}
	c.text = text
	return text, true
}

func sendJSON(ctx context.Context, conn *websocket.Conn, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := conn.Write(ctx, websocket.MessageText, b); err != nil {
		return errors.Join(errors.New("send failed"), err)
	}
	return nil
}
