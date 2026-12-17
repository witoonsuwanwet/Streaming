package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const playoutDelayURI = "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"

// PlayoutDelayConfig holds a live-updatable maximum RTP playout-delay ceiling (in ms)
// so LAN stays near-zero latency (0..60ms) while Wi-Fi (0..120ms), Hotspot (0..150ms),
// and Tunnel (0..300ms) absorb jitter smoothly without dropping frames.
type PlayoutDelayConfig struct {
	maxMs   atomic.Int32
	encoded atomic.Pointer[[]byte]
}

func newPlayoutDelayConfig(initialMaxMs int) *PlayoutDelayConfig {
	cfg := &PlayoutDelayConfig{}
	cfg.SetMaxMs(initialMaxMs)
	return cfg
}

func encodePlayoutDelayExt(minMs, maxMs int) []byte {
	if minMs < 0 {
		minMs = 0
	}
	if maxMs < minMs {
		maxMs = minMs
	}
	// WebRTC playout-delay RTP header extension uses 12-bit values in 10ms units (0..4095)
	minUnits := minMs / 10
	maxUnits := (maxMs + 9) / 10
	if minUnits > 0xFFF {
		minUnits = 0xFFF
	}
	if maxUnits > 0xFFF {
		maxUnits = 0xFFF
	}
	return []byte{
		byte((minUnits >> 4) & 0xFF),
		byte(((minUnits & 0x0F) << 4) | ((maxUnits >> 8) & 0x0F)),
		byte(maxUnits & 0xFF),
	}
}

func (c *PlayoutDelayConfig) SetMaxMs(ms int) int {
	if ms < 0 {
		ms = 0
	}
	if ms > 40950 {
		ms = 40950
	}
	c.maxMs.Store(int32(ms))
	ext := encodePlayoutDelayExt(0, ms)
	c.encoded.Store(&ext)
	return ms
}

func (c *PlayoutDelayConfig) MaxMs() int {
	return int(c.maxMs.Load())
}

func (c *PlayoutDelayConfig) ExtensionBytes() []byte {
	if p := c.encoded.Load(); p != nil {
		return *p
	}
	return encodePlayoutDelayExt(0, 120)
}

// PlayoutDelayInterceptor injects RTP playout-delay (min=0ms, max=adaptive) on every video packet.
type PlayoutDelayInterceptor struct {
	interceptor.NoOp
	cfg *PlayoutDelayConfig
}

type PlayoutDelayFactory struct {
	cfg *PlayoutDelayConfig
}

func (f *PlayoutDelayFactory) NewInterceptor(id string) (interceptor.Interceptor, error) {
	return &PlayoutDelayInterceptor{cfg: f.cfg}, nil
}

func (p *PlayoutDelayInterceptor) BindLocalStream(info *interceptor.StreamInfo, writer interceptor.RTPWriter) interceptor.RTPWriter {
	if !strings.HasPrefix(strings.ToLower(info.MimeType), "video/") {
		return writer
	}
	var extID uint8
	for _, ext := range info.RTPHeaderExtensions {
		if ext.URI == playoutDelayURI {
			extID = uint8(ext.ID)
			break
		}
	}
	if extID == 0 {
		return writer
	}
	return interceptor.RTPWriterFunc(func(header *rtp.Header, payload []byte, attributes interceptor.Attributes) (int, error) {
		_ = header.SetExtension(extID, p.cfg.ExtensionBytes())
		return writer.Write(header, payload, attributes)
	})
}

// framePacer produces steady 1/fps RTP sample durations (immune to Node/TCP arrival burst jitter)
// and only clamps toward real elapsed time during idle/static pauses or genuinely slow capture.
type framePacer struct {
	nominalDur    time.Duration
	idleThreshold time.Duration
	maxClampDur   time.Duration
	started       bool
	lastEmit      time.Time
	virtualNow    time.Time
}

func newFramePacer(fps float64) *framePacer {
	if fps < 1 || fps > 240 {
		fps = 60
	}
	// Use math.Ceil so 90kHz RTP tick conversion uint32(dur.Seconds() * 90000) yields exact
	// integer ticks (1500 for 60fps, 3000 for 30fps, 750 for 120fps) instead of truncating to 1499/2999.
	nominal := time.Duration(math.Ceil(float64(time.Second) / fps))
	idleThr := 4 * nominal
	if idleThr < 100*time.Millisecond {
		idleThr = 100 * time.Millisecond
	}
	return &framePacer{
		nominalDur:    nominal,
		idleThreshold: idleThr,
		maxClampDur:   250 * time.Millisecond,
	}
}

func (p *framePacer) nextDuration(now time.Time) time.Duration {
	if !p.started {
		p.started = true
		p.lastEmit = now
		p.virtualNow = now.Add(p.nominalDur)
		return p.nominalDur
	}
	elapsed := now.Sub(p.lastEmit)
	p.lastEmit = now

	drift := now.Sub(p.virtualNow)

	if elapsed >= p.idleThreshold || drift >= 150*time.Millisecond {
		dur := elapsed
		if dur < p.nominalDur {
			dur = p.nominalDur
		}
		if dur > p.maxClampDur {
			dur = p.maxClampDur
		}
		if drift > 500*time.Millisecond {
			p.virtualNow = now.Add(p.nominalDur)
		} else {
			p.virtualNow = p.virtualNow.Add(dur)
		}
		return dur
	}

	dur := p.nominalDur
	p.virtualNow = p.virtualNow.Add(dur)
	if p.virtualNow.Sub(now) > 150*time.Millisecond {
		p.virtualNow = now.Add(150 * time.Millisecond)
	}
	return dur
}

// ===== Stream Channel State =====
type StreamChannel struct {
	mu          sync.RWMutex
	id          string
	isAudio     bool
	videoTrack  *webrtc.TrackLocalStaticSample
	audioTrack  *webrtc.TrackLocalStaticSample
	sps         []byte
	pps         []byte
	oggHeadPage []byte
	oggTagsPage []byte
	viewers     map[*webrtc.PeerConnection]struct{}
	taps        map[chan []byte]struct{}
	audioTaps   map[chan []byte]struct{}
	lastFrameAt time.Time
	framesSent  uint64
}

func newVideoChannel(id string) (*StreamChannel, error) {
	vTrack, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeH264,
			ClockRate:   90000,
			SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
		},
		"video-"+id,
		"lan-extend-"+id,
	)
	if err != nil {
		return nil, err
	}
	aTrack, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   48000,
			Channels:    2,
			SDPFmtpLine: "minptime=10;useinbandfec=1",
		},
		"audio-"+id,
		"lan-extend-"+id,
	)
	if err != nil {
		return nil, err
	}
	return &StreamChannel{
		id:         id,
		videoTrack: vTrack,
		audioTrack: aTrack,
		viewers:    make(map[*webrtc.PeerConnection]struct{}),
		taps:       make(map[chan []byte]struct{}),
		audioTaps:  make(map[chan []byte]struct{}),
	}, nil
}

func newAudioChannel() (*StreamChannel, error) {
	track, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   48000,
			Channels:    2,
			SDPFmtpLine: "minptime=10;useinbandfec=1",
		},
		"audio-main",
		"lan-extend-audio",
	)
	if err != nil {
		return nil, err
	}
	return &StreamChannel{
		id:         "audio",
		isAudio:    true,
		audioTrack: track,
		viewers:    make(map[*webrtc.PeerConnection]struct{}),
		taps:       make(map[chan []byte]struct{}),
		audioTaps:  make(map[chan []byte]struct{}),
	}, nil
}

func (ch *StreamChannel) addViewer(pc *webrtc.PeerConnection) int {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.viewers[pc] = struct{}{}
	return len(ch.viewers)
}

func (ch *StreamChannel) removeViewer(pc *webrtc.PeerConnection) int {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	delete(ch.viewers, pc)
	return len(ch.viewers)
}

func (ch *StreamChannel) viewerCount() int {
	ch.mu.RLock()
	defer ch.mu.RUnlock()
	return len(ch.viewers) + len(ch.taps)
}

func (ch *StreamChannel) broadcastTap(data []byte) {
	ch.mu.RLock()
	if len(ch.taps) == 0 {
		ch.mu.RUnlock()
		return
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	for tap := range ch.taps {
		select {
		case tap <- cp:
		default:
			// Drop if tap consumer is slow — zero backpressure on WebRTC!
		}
	}
	ch.mu.RUnlock()
}

func (ch *StreamChannel) broadcastAudioTap(page []byte) {
	ch.mu.RLock()
	if len(ch.audioTaps) == 0 {
		ch.mu.RUnlock()
		return
	}
	cp := make([]byte, len(page))
	copy(cp, page)
	for tap := range ch.audioTaps {
		select {
		case tap <- cp:
		default:
		}
	}
	ch.mu.RUnlock()
}

// ===== Engine =====
type Engine struct {
	mu         sync.RWMutex
	channels   map[string]*StreamChannel
	api        *webrtc.API
	playoutCfg *PlayoutDelayConfig
	notifyBase string
	httpPort   int
	mediaPort  int
}

func isVirtualIface(name string) bool {
	l := strings.ToLower(name)
	for _, kw := range []string{"wsl", "vethernet", "virtualbox", "vmware", "docker", "tailscale", "zerotier", "radmin", "hamachi", "openvpn", "wireguard", "wintun", "clash", "loopback"} {
		if strings.Contains(l, kw) {
			return true
		}
	}
	return false
}

func newEngine(httpPort, mediaPort, maxPlayoutMs int, notifyBase string) (*Engine, error) {
	me := &webrtc.MediaEngine{}
	// Register H.264 (Baseline/Main/High) + Opus
	if err := me.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeH264,
			ClockRate:   90000,
			SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
		},
		PayloadType: 96,
	}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, err
	}
	if err := me.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   48000,
			Channels:    2,
			SDPFmtpLine: "minptime=10;useinbandfec=1",
		},
		PayloadType: 111,
	}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, err
	}

	// Register RTP playout-delay extension so browsers disable their jitter buffer!
	if err := me.RegisterHeaderExtension(
		webrtc.RTPHeaderExtensionCapability{URI: playoutDelayURI},
		webrtc.RTPCodecTypeVideo,
	); err != nil {
		return nil, err
	}

	playoutCfg := newPlayoutDelayConfig(maxPlayoutMs)
	ir := &interceptor.Registry{}
	ir.Add(&PlayoutDelayFactory{cfg: playoutCfg})
	if err := webrtc.RegisterDefaultInterceptors(me, ir); err != nil {
		return nil, err
	}

	se := webrtc.SettingEngine{}
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeTCP4})
	se.SetInterfaceFilter(func(ifaceName string) bool {
		return !isVirtualIface(ifaceName)
	})
	se.SetICETimeouts(10*time.Second, 25*time.Second, 2*time.Second)

	udpConn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: mediaPort})
	if err != nil {
		return nil, fmt.Errorf("listen UDP :%d failed: %w", mediaPort, err)
	}
	_ = udpConn.SetWriteBuffer(4 * 1024 * 1024)
	_ = udpConn.SetReadBuffer(2 * 1024 * 1024)
	udpMux := webrtc.NewICEUDPMux(nil, udpConn)
	se.SetICEUDPMux(udpMux)

	tcpLn, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4zero, Port: mediaPort})
	if err == nil {
		tcpMux := webrtc.NewICETCPMux(nil, tcpLn, 8)
		se.SetICETCPMux(tcpMux)
	}

	api := webrtc.NewAPI(
		webrtc.WithMediaEngine(me),
		webrtc.WithInterceptorRegistry(ir),
		webrtc.WithSettingEngine(se),
	)

	audioCh, err := newAudioChannel()
	if err != nil {
		return nil, err
	}

	eng := &Engine{
		channels:   map[string]*StreamChannel{"audio": audioCh},
		api:        api,
		playoutCfg: playoutCfg,
		notifyBase: strings.TrimRight(notifyBase, "/"),
		httpPort:   httpPort,
		mediaPort:  mediaPort,
	}
	return eng, nil
}

func (e *Engine) getOrCreateVideoChannel(id string) (*StreamChannel, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if ch, ok := e.channels[id]; ok {
		return ch, nil
	}
	ch, err := newVideoChannel(id)
	if err != nil {
		return nil, err
	}
	e.channels[id] = ch
	return ch, nil
}

func (e *Engine) notifyNode(path string) {
	if e.notifyBase == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", e.notifyBase+path, nil)
	if err != nil {
		return
	}
	resp, err := http.DefaultClient.Do(req)
	if err == nil && resp != nil {
		_ = resp.Body.Close()
	}
}

// ===== Fast Annex-B H.264 Ingest (Zero-Buffer -> Pion SRTP) =====
func findStartCode(b []byte, from int) (pos int, scLen int) {
	n := len(b)
	for i := from; i+2 < n; i++ {
		if b[i] == 0 && b[i+1] == 0 {
			if b[i+2] == 1 {
				return i, 3
			}
			if i+3 < n && b[i+2] == 0 && b[i+3] == 1 {
				return i, 4
			}
		}
	}
	return -1, 0
}

func (e *Engine) handleVideoIngest(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/ingest/video/")
	if id == "" {
		http.Error(w, "missing id", 400)
		return
	}
	ch, err := e.getOrCreateVideoChannel(id)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}

	fps := 60.0
	if rawFps := strings.TrimSpace(r.URL.Query().Get("fps")); rawFps != "" {
		if parsed, err := strconv.ParseFloat(rawFps, 64); err == nil && parsed >= 1 && parsed <= 240 {
			fps = parsed
		}
	}

	buf := make([]byte, 0, 256*1024)
	tmp := make([]byte, 64*1024)
	au := make([]byte, 0, 128*1024)
	hasVcl := false
	pacer := newFramePacer(fps)
	startCode4 := []byte{0x00, 0x00, 0x00, 0x01}

	flushAU := func() {
		if !hasVcl || len(au) == 0 {
			au = au[:0]
			hasVcl = false
			return
		}
		now := time.Now()
		dur := pacer.nextDuration(now)

		_ = ch.videoTrack.WriteSample(media.Sample{
			Data:     au,
			Duration: dur,
		})
		ch.broadcastTap(au)

		ch.mu.Lock()
		ch.lastFrameAt = now
		ch.framesSent++
		ch.mu.Unlock()

		au = au[:0]
		hasVcl = false
	}

	processNAL := func(nal []byte) {
		if len(nal) == 0 {
			return
		}
		nalType := nal[0] & 0x1F

		// Access Unit boundary detection (ITU-T H.264 7.4.1.2.4):
		// Non-VCL delimiters AUD(9)/SPS(7)/PPS(8)/SEI(6) always start a new AU once we have VCL slices.
		// For VCL slices (1, 5), only flush when first_mb_in_slice == 0 (MSB of nal[1] is 1 in ue(v));
		// continuation slices (first_mb_in_slice > 0, e.g. libx264 -tune zerolatency sliced-threads)
		// belong to the SAME frame and must be kept inside the current AU!
		if hasVcl {
			isNewAU := nalType == 9 || nalType == 7 || nalType == 8 || nalType == 6
			if !isNewAU && (nalType == 5 || nalType == 1) {
				if len(nal) < 2 || (nal[1]&0x80) != 0 {
					isNewAU = true
				}
			}
			if isNewAU {
				flushAU()
			}
		}

		if nalType == 7 {
			ch.mu.Lock()
			ch.sps = append(ch.sps[:0], nal...)
			ch.mu.Unlock()
			au = append(au, startCode4...)
			au = append(au, nal...)
			return
		}
		if nalType == 8 {
			ch.mu.Lock()
			ch.pps = append(ch.pps[:0], nal...)
			ch.mu.Unlock()
			au = append(au, startCode4...)
			au = append(au, nal...)
			return
		}
		if nalType == 5 {
			// Ensure SPS+PPS precede every IDR frame for instant WebRTC mid-stream lock!
			if !bytes.Contains(au, startCode4) {
				ch.mu.RLock()
				if len(ch.sps) > 0 && len(ch.pps) > 0 {
					au = append(au, startCode4...)
					au = append(au, ch.sps...)
					au = append(au, startCode4...)
					au = append(au, ch.pps...)
				}
				ch.mu.RUnlock()
			}
			au = append(au, startCode4...)
			au = append(au, nal...)
			hasVcl = true
			return
		}
		if nalType == 1 {
			au = append(au, startCode4...)
			au = append(au, nal...)
			hasVcl = true
			return
		}
	}

	for {
		n, readErr := r.Body.Read(tmp)
		if n > 0 {
			buf = append(buf, tmp[:n]...)
			pos, scLen := findStartCode(buf, 0)
			for pos >= 0 {
				nextPos, nextSc := findStartCode(buf, pos+scLen)
				if nextPos < 0 {
					if pos > 0 {
						buf = append(buf[:0], buf[pos:]...)
					}
					break
				}
				nal := buf[pos+scLen : nextPos]
				processNAL(nal)
				pos = nextPos
				scLen = nextSc
			}
		}
		if readErr != nil {
			if len(buf) > 4 {
				pos, scLen := findStartCode(buf, 0)
				if pos >= 0 && pos+scLen < len(buf) {
					processNAL(buf[pos+scLen:])
				}
			}
			flushAU()
			break
		}
	}
	w.WriteHeader(http.StatusOK)
}

// ===== Zero-Buffer Ogg Opus Audio Ingest (Proper RFC 3533 Segment Packet Splitting!) =====
// Splits each Ogg page's lacing table into individual single Opus packets (RFC 7587 compliant)
// so Chrome / Android TV WebRTC Opus decoder plays crystal-clear audio with zero packet corruption!
func (e *Engine) handleAudioIngest(w http.ResponseWriter, r *http.Request) {
	var ch *StreamChannel
	var err error
	if strings.HasPrefix(r.URL.Path, "/ingest/audio/") {
		id := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/ingest/audio/"))
		if id != "" {
			ch, err = e.getOrCreateVideoChannel(id)
			if err != nil {
				http.Error(w, err.Error(), 500)
				return
			}
		}
	}
	if ch == nil {
		ch = e.channels["audio"]
	}
	if ch == nil || ch.audioTrack == nil {
		http.Error(w, "audio track unavailable", 500)
		return
	}
	hdr := make([]byte, 27)
	pktBuf := make([]byte, 0, 2048)

	for {
		// Sync to "OggS" page capture pattern
		if _, err := io.ReadFull(r.Body, hdr); err != nil {
			break
		}
		if string(hdr[0:4]) != "OggS" {
			break
		}
		numSegs := int(hdr[26])
		segTable := make([]byte, numSegs)
		if _, err := io.ReadFull(r.Body, segTable); err != nil {
			break
		}
		bodyLen := 0
		for _, s := range segTable {
			bodyLen += int(s)
		}
		body := make([]byte, bodyLen)
		if _, err := io.ReadFull(r.Body, body); err != nil {
			break
		}

		// Preserve raw Ogg page for HTTP /tap-audio/{id} (MSE Video+Audio fMP4 Online Tunnel!)
		rawPage := make([]byte, 0, 27+numSegs+bodyLen)
		rawPage = append(rawPage, hdr...)
		rawPage = append(rawPage, segTable...)
		rawPage = append(rawPage, body...)

		if bytes.HasPrefix(body, []byte("OpusHead")) {
			ch.mu.Lock()
			ch.oggHeadPage = rawPage
			ch.mu.Unlock()
		} else if bytes.HasPrefix(body, []byte("OpusTags")) {
			ch.mu.Lock()
			ch.oggTagsPage = rawPage
			ch.mu.Unlock()
		} else {
			ch.broadcastAudioTap(rawPage)
		}

		// Extract each individual Opus packet using the Ogg lacing table
		off := 0
		for _, segLen := range segTable {
			n := int(segLen)
			pktBuf = append(pktBuf, body[off:off+n]...)
			off += n
			if n < 255 {
				// Complete individual Opus packet!
				if len(pktBuf) > 0 && !bytes.HasPrefix(pktBuf, []byte("OpusHead")) && !bytes.HasPrefix(pktBuf, []byte("OpusTags")) {
					out := make([]byte, len(pktBuf))
					copy(out, pktBuf)
					_ = ch.audioTrack.WriteSample(media.Sample{
						Data:     out,
						Duration: 20 * time.Millisecond,
					})
					ch.mu.Lock()
					ch.lastFrameAt = time.Now()
					ch.framesSent++
					ch.mu.Unlock()
				}
				pktBuf = pktBuf[:0]
			}
		}
	}
	w.WriteHeader(http.StatusOK)
}

// ===== Raw Ogg Opus HTTP Audio Tap (for WS-fMP4 MSE Online Backup Audio) =====
func (e *Engine) handleAudioTap(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/tap-audio/"))
	if id == "" {
		http.Error(w, "missing id", 400)
		return
	}
	ch, err := e.getOrCreateVideoChannel(id)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}

	// Wait briefly for On-Demand audio encoder to emit Ogg OpusHead/OpusTags headers
	var headPage, tagsPage []byte
	deadline := time.Now().Add(2500 * time.Millisecond)
	for time.Now().Before(deadline) {
		ch.mu.RLock()
		if len(ch.oggHeadPage) > 0 && len(ch.oggTagsPage) > 0 {
			headPage = append([]byte(nil), ch.oggHeadPage...)
			tagsPage = append([]byte(nil), ch.oggTagsPage...)
		}
		ch.mu.RUnlock()
		if len(headPage) > 0 {
			break
		}
		select {
		case <-r.Context().Done():
			return
		case <-time.After(40 * time.Millisecond):
		}
	}
	if len(headPage) == 0 || len(tagsPage) == 0 {
		http.Error(w, "audio stream not active", 503)
		return
	}

	tap := make(chan []byte, 48)
	ch.mu.Lock()
	ch.audioTaps[tap] = struct{}{}
	ch.mu.Unlock()
	defer func() {
		ch.mu.Lock()
		delete(ch.audioTaps, tap)
		ch.mu.Unlock()
	}()

	w.Header().Set("Content-Type", "audio/ogg")
	w.Header().Set("Cache-Control", "no-store")
	flusher, _ := w.(http.Flusher)
	_, _ = w.Write(headPage)
	_, _ = w.Write(tagsPage)
	if flusher != nil {
		flusher.Flush()
	}

	for {
		select {
		case <-r.Context().Done():
			return
		case page := <-tap:
			if _, err := w.Write(page); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
	}
}

// ===== Raw Annex-B H.264 HTTP Tap (for MSE Fallback & DLNA TS) =====
func (e *Engine) handleTap(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/tap/")
	if id == "" {
		http.Error(w, "missing id", 400)
		return
	}
	ch, err := e.getOrCreateVideoChannel(id)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}

	tap := make(chan []byte, 32)
	ch.mu.Lock()
	ch.taps[tap] = struct{}{}
	sps := append([]byte(nil), ch.sps...)
	pps := append([]byte(nil), ch.pps...)
	ch.mu.Unlock()

	// Ensure on-demand encoder wakes up for tap viewers too
	e.notifyNode("/internal/viewer-join/" + id)

	defer func() {
		ch.mu.Lock()
		delete(ch.taps, tap)
		rem := len(ch.viewers) + len(ch.taps)
		ch.mu.Unlock()
		if rem == 0 {
			go e.notifyNode("/internal/viewer-leave/" + id)
		}
	}()

	w.Header().Set("Content-Type", "video/h264")
	w.Header().Set("Cache-Control", "no-store")
	flusher, _ := w.(http.Flusher)

	sc := []byte{0x00, 0x00, 0x00, 0x01}
	if len(sps) > 0 && len(pps) > 0 {
		_, _ = w.Write(sc)
		_, _ = w.Write(sps)
		_, _ = w.Write(sc)
		_, _ = w.Write(pps)
		if flusher != nil {
			flusher.Flush()
		}
	}

	for {
		select {
		case <-r.Context().Done():
			return
		case data := <-tap:
			if _, err := w.Write(data); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
	}
}

// ===== WHEP WebRTC Signaling (/{id}/whep) =====
func (e *Engine) handleWhep(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS, DELETE")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) < 2 || parts[1] != "whep" {
		http.Error(w, "invalid whep path", 404)
		return
	}
	id := parts[0]

	var ch *StreamChannel
	var err error
	if id == "audio" {
		ch = e.channels["audio"]
	} else {
		ch, err = e.getOrCreateVideoChannel(id)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		// Wake up On-Demand encoder before completing WHEP handshake!
		e.notifyNode("/internal/viewer-join/" + id)
	}

	offerBytes, err := io.ReadAll(io.LimitReader(r.Body, 256*1024))
	if err != nil || len(offerBytes) == 0 {
		http.Error(w, "empty SDP offer", 400)
		return
	}

	pc, err := e.api.NewPeerConnection(webrtc.Configuration{ICEServers: nil})
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}

	offerStr := string(offerBytes)
	wantsAudio := strings.Contains(offerStr, "m=audio ")

	if ch.isAudio {
		if _, err := pc.AddTrack(ch.audioTrack); err != nil {
			_ = pc.Close()
			http.Error(w, err.Error(), 500)
			return
		}
	} else {
		sender, err := pc.AddTrack(ch.videoTrack)
		if err != nil {
			_ = pc.Close()
			http.Error(w, err.Error(), 500)
			return
		}
		go func() {
			rtcpBuf := make([]byte, 1500)
			for {
				if _, _, err := sender.Read(rtcpBuf); err != nil {
					return
				}
			}
		}()

		// Bundle THIS screen's own isolated Opus audio track into the same WebRTC PeerConnection!
		if wantsAudio {
			aTrack := ch.audioTrack
			if aTrack == nil {
				if fallbackCh := e.channels["audio"]; fallbackCh != nil {
					aTrack = fallbackCh.audioTrack
				}
			}
			if aTrack != nil {
				if aSender, err := pc.AddTrack(aTrack); err == nil {
					go func() {
						rtcpBuf := make([]byte, 1500)
						for {
							if _, _, err := aSender.Read(rtcpBuf); err != nil {
								return
							}
						}
					}()
				}
			}
		}
	}

	ch.addViewer(pc)
	var discMu sync.Mutex
	var discTimer *time.Timer
	var closeOnce sync.Once
	cleanupViewer := func() {
		closeOnce.Do(func() {
			discMu.Lock()
			if discTimer != nil {
				discTimer.Stop()
				discTimer = nil
			}
			discMu.Unlock()
			_ = pc.Close()
			rem := ch.removeViewer(pc)
			if !ch.isAudio && rem == 0 {
				go e.notifyNode("/internal/viewer-leave/" + id)
			}
		})
	}
	pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		switch state {
		case webrtc.ICEConnectionStateConnected, webrtc.ICEConnectionStateCompleted:
			discMu.Lock()
			if discTimer != nil {
				discTimer.Stop()
				discTimer = nil
			}
			discMu.Unlock()
		case webrtc.ICEConnectionStateDisconnected:
			// Transient Wi-Fi / SoftAP hiccup: allow 12s for ICE to self-heal before tearing down!
			discMu.Lock()
			if discTimer == nil {
				discTimer = time.AfterFunc(12*time.Second, func() {
					if pc.ICEConnectionState() == webrtc.ICEConnectionStateDisconnected ||
						pc.ICEConnectionState() == webrtc.ICEConnectionStateFailed ||
						pc.ICEConnectionState() == webrtc.ICEConnectionStateClosed {
						cleanupViewer()
					}
				})
			}
			discMu.Unlock()
		case webrtc.ICEConnectionStateFailed, webrtc.ICEConnectionStateClosed:
			cleanupViewer()
		}
	})

	if err := pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  string(offerBytes),
	}); err != nil {
		_ = pc.Close()
		ch.removeViewer(pc)
		http.Error(w, err.Error(), 400)
		return
	}

	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		_ = pc.Close()
		ch.removeViewer(pc)
		http.Error(w, err.Error(), 500)
		return
	}

	gatherComplete := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		_ = pc.Close()
		ch.removeViewer(pc)
		http.Error(w, err.Error(), 500)
		return
	}

	select {
	case <-gatherComplete:
	case <-time.After(600 * time.Millisecond):
	}

	w.Header().Set("Content-Type", "application/sdp")
	w.Header().Set("Location", fmt.Sprintf("/%s/whep/session", id))
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write([]byte(pc.LocalDescription().SDP))
}

func (e *Engine) handleStats(w http.ResponseWriter, r *http.Request) {
	e.mu.RLock()
	out := make(map[string]any, len(e.channels))
	for id, ch := range e.channels {
		ch.mu.RLock()
		out[id] = map[string]any{
			"viewers":    len(ch.viewers) + len(ch.taps),
			"webrtc":     len(ch.viewers),
			"taps":       len(ch.taps),
			"framesSent": ch.framesSent,
			"active":     time.Since(ch.lastFrameAt) < 3*time.Second,
		}
		ch.mu.RUnlock()
	}
	e.mu.RUnlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}

func (e *Engine) handlePlayoutDelay(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		var nextMs int
		hasVal := false
		if q := strings.TrimSpace(r.URL.Query().Get("maxMs")); q != "" {
			if parsed, err := strconv.Atoi(q); err == nil {
				nextMs = parsed
				hasVal = true
			}
		}
		if !hasVal && r.Body != nil {
			var body struct {
				MaxMs *int `json:"maxMs"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err == nil && body.MaxMs != nil {
				nextMs = *body.MaxMs
				hasVal = true
			}
		}
		if !hasVal {
			http.Error(w, "missing maxMs", http.StatusBadRequest)
			return
		}
		applied := e.playoutCfg.SetMaxMs(nextMs)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":           true,
			"maxPlayoutMs": applied,
		})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"maxPlayoutMs": e.playoutCfg.MaxMs(),
	})
}

func main() {
	httpPort := flag.Int("http-port", 8889, "Local WHEP & ingest HTTP port")
	mediaPort := flag.Int("media-port", 8189, "WebRTC UDP/TCP Mux media port")
	maxPlayoutMs := flag.Int("max-playout-ms", 120, "Maximum RTP playout-delay ceiling in ms (LAN=60, Wi-Fi=120, Hotspot=150, Tunnel=300)")
	notifyBase := flag.String("notify", "http://127.0.0.1:8090", "Node.js callback base URL")
	flag.Parse()

	eng, err := newEngine(*httpPort, *mediaPort, *maxPlayoutMs, *notifyBase)
	if err != nil {
		log.Fatalf("init webrtc-engine failed: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/ingest/video/", eng.handleVideoIngest)
	mux.HandleFunc("/ingest/audio/", eng.handleAudioIngest)
	mux.HandleFunc("/ingest/audio", eng.handleAudioIngest)
	mux.HandleFunc("/tap/", eng.handleTap)
	mux.HandleFunc("/tap-audio/", eng.handleAudioTap)
	mux.HandleFunc("/internal/stats", eng.handleStats)
	mux.HandleFunc("/internal/playout-delay", eng.handlePlayoutDelay)
	mux.HandleFunc("/", eng.handleWhep)

	addr := fmt.Sprintf("127.0.0.1:%d", *httpPort)
	log.Printf("Direct Zero-Buffer WebRTC Engine listening on %s (Media UDP/TCP :%d, playout-delay=0..%dms)", addr, *mediaPort, eng.playoutCfg.MaxMs())
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatalf("HTTP server error: %v", err)
	}
}
