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
	"github.com/pion/rtcp"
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

// PacketPacerInterceptor smooths large multi-packet video bursts (e.g. IDR keyframes)
// across ~2-5ms instead of dumping 60+ UDP packets into Wi-Fi SoftAP/router queues in 0.1ms.
type PacketPacerFactory struct{}

type PacketPacerInterceptor struct {
	interceptor.NoOp
}

func (f *PacketPacerFactory) NewInterceptor(_ string) (interceptor.Interceptor, error) {
	return &PacketPacerInterceptor{}, nil
}

func (p *PacketPacerInterceptor) BindLocalStream(info *interceptor.StreamInfo, writer interceptor.RTPWriter) interceptor.RTPWriter {
	if !strings.HasPrefix(strings.ToLower(info.MimeType), "video/") {
		return writer
	}
	var mu sync.Mutex
	var lastTS uint32
	var burstPkts int
	return interceptor.RTPWriterFunc(func(header *rtp.Header, payload []byte, attributes interceptor.Attributes) (int, error) {
		var sleepDur time.Duration
		if len(payload) > 200 {
			mu.Lock()
			if header.Timestamp == lastTS {
				burstPkts++
				// With timeBeginPeriod(1) active, yield 1ms every 16 large packets (max 3 yields = <=3ms/frame, R3-06)
				// Smooths huge IDR bursts for Wi-Fi APs without ever stalling WriteSample or overflowing videoCh.
				if burstPkts%16 == 0 && burstPkts <= 48 {
					sleepDur = time.Millisecond
				}
			} else {
				lastTS = header.Timestamp
				burstPkts = 1
			}
			mu.Unlock()
		}
		if sleepDur > 0 {
			time.Sleep(sleepDur)
		}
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
		maxClampDur:   100 * time.Millisecond,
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
	catchupThr := 2 * p.nominalDur
	if catchupThr < 30*time.Millisecond {
		catchupThr = 30 * time.Millisecond
	}

	// True idle pause (e.g. static screen >= idleThreshold): clamp single RTP jump and re-anchor cleanly.
	if elapsed >= p.idleThreshold {
		dur := elapsed
		if dur < p.nominalDur {
			dur = p.nominalDur
		}
		if dur > p.maxClampDur {
			dur = p.maxClampDur
		}
		p.virtualNow = now.Add(p.nominalDur)
		return dur
	}

	// Sustained slower-than-nominal capture (e.g. 17fps or 39fps on a 60fps channel):
	// advance RTP timeline by actual wall-clock catch-up WITHOUT discarding accumulated drift,
	// keeping Video RTP clock locked 1:1 with Audio RTP clock so browser jitterBufferDelay never explodes!
	if drift >= catchupThr {
		dur := drift + p.nominalDur
		if dur < p.nominalDur {
			dur = p.nominalDur
		}
		if dur > p.maxClampDur {
			dur = p.maxClampDur
		}
		p.virtualNow = p.virtualNow.Add(dur)
		// Only re-anchor if we somehow fell massively behind (>500ms stall)
		if now.Sub(p.virtualNow) > 500*time.Millisecond {
			p.virtualNow = now.Add(p.nominalDur)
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

// ===== Per-Peer Isolated Sink (prevents one slow ICE-TCP viewer from blocking all viewers & FFmpeg ingest!) =====
type viewerSink struct {
	pc           *webrtc.PeerConnection
	videoTrack   *webrtc.TrackLocalStaticSample
	audioTrack   *webrtc.TrackLocalStaticSample
	videoCh      chan media.Sample
	audioCh      chan media.Sample
	isExternal   bool
	connected    atomic.Bool // Becomes true only once DTLS/SRTP is ready so pre-handshake frames never poison gotIdr!
	gotIdr       atomic.Bool
	lastPliSeed  atomic.Int64
	done         chan struct{}
	closeOnce    sync.Once
}

type tapSink struct {
	ch     chan []byte
	gotIdr atomic.Bool
}

func (v *viewerSink) stop() {
	v.closeOnce.Do(func() {
		close(v.done)
	})
}

func (v *viewerSink) startWriters() {
	if v.videoTrack != nil && v.videoCh != nil {
		go func() {
			for {
				select {
				case <-v.done:
					return
				case s := <-v.videoCh:
					_ = v.videoTrack.WriteSample(s)
				}
			}
		}()
	}
	if v.audioTrack != nil && v.audioCh != nil {
		go func() {
			for {
				select {
				case <-v.done:
					return
				case s := <-v.audioCh:
					_ = v.audioTrack.WriteSample(s)
				}
			}
		}()
	}
}

// ===== Stream Channel State =====
type StreamChannel struct {
	mu              sync.RWMutex
	notifyMu        sync.Mutex
	id              string
	isAudio         bool
	codec           string // "h264" (default) or "h265"
	videoIngestGen  atomic.Uint64
	audioIngestGen  atomic.Uint64
	notifySeq       uint64
	latestNotifySeq atomic.Uint64
	rtpConn         *net.UDPConn
	rtpPort         int
	vps             []byte
	sps             []byte
	pps             []byte
	lastIDR         []byte
	lastIDRAt       time.Time
	lastNominalDur  time.Duration
	oggHeadPage     []byte
	oggTagsPage     []byte
	viewers         map[*webrtc.PeerConnection]*viewerSink
	taps            map[*tapSink]struct{}
	audioTaps       map[chan []byte]struct{}
	hadExternal     atomic.Bool
	lastVideoAt     time.Time
	videoFramesSent uint64
	videoBytesSent  uint64
	bpsWindowStart  time.Time
	bpsWindowBytes  uint64
	liveKbps        int
	lastAudioAt     time.Time
	audioPktsSent   uint64
	pliCount        atomic.Uint64
	nackCount       atomic.Uint64
	lossPctX100     atomic.Uint32
	lastRtcpAlertMs atomic.Int64
}

func newVideoChannel(id string) (*StreamChannel, error) {
	return &StreamChannel{
		id:        id,
		codec:     "h264",
		viewers:   make(map[*webrtc.PeerConnection]*viewerSink),
		taps:      make(map[*tapSink]struct{}),
		audioTaps: make(map[chan []byte]struct{}),
	}, nil
}

func (ch *StreamChannel) getCodec() string {
	ch.mu.RLock()
	c := ch.codec
	ch.mu.RUnlock()
	if c == "" {
		return "h264"
	}
	return c
}

func newAudioChannel() (*StreamChannel, error) {
	return &StreamChannel{
		id:        "audio",
		isAudio:   true,
		viewers:   make(map[*webrtc.PeerConnection]*viewerSink),
		taps:      make(map[*tapSink]struct{}),
		audioTaps: make(map[chan []byte]struct{}),
	}, nil
}

func (ch *StreamChannel) externalWebRtcCountLocked() int {
	n := 0
	for _, s := range ch.viewers {
		if s.isExternal {
			n++
		}
	}
	return n
}

func (ch *StreamChannel) addViewer(sink *viewerSink) (int, int, uint64) {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.viewers[sink.pc] = sink
	if sink.isExternal {
		ch.hadExternal.Store(true)
	}
	ch.notifySeq++
	seq := ch.notifySeq
	ch.latestNotifySeq.Store(seq)
	return len(ch.viewers) + len(ch.taps), ch.externalWebRtcCountLocked(), seq
}

func (ch *StreamChannel) removeViewer(pc *webrtc.PeerConnection) (int, int, bool, uint64) {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	sink, existed := ch.viewers[pc]
	var seq uint64
	if existed {
		delete(ch.viewers, pc)
		sink.stop()
		ch.notifySeq++
		seq = ch.notifySeq
		ch.latestNotifySeq.Store(seq)
	}
	return len(ch.viewers) + len(ch.taps), ch.externalWebRtcCountLocked(), existed, seq
}

func (ch *StreamChannel) viewerCount() int {
	ch.mu.RLock()
	defer ch.mu.RUnlock()
	return len(ch.viewers) + len(ch.taps)
}

func (ch *StreamChannel) seedCachedIdr(sink *viewerSink) {
	if sink == nil || sink.videoCh == nil || sink.gotIdr.Load() {
		return
	}
	ch.mu.RLock()
	if len(ch.lastIDR) == 0 || time.Since(ch.lastIDRAt) > 8*time.Second {
		ch.mu.RUnlock()
		return
	}
	cp := make([]byte, len(ch.lastIDR))
	copy(cp, ch.lastIDR)
	dur := ch.lastNominalDur
	ch.mu.RUnlock()

	if dur <= 0 {
		dur = 33 * time.Millisecond
	}
	if sink.gotIdr.CompareAndSwap(false, true) {
		select {
		case sink.videoCh <- media.Sample{Data: cp, Duration: dur}:
		default:
		}
	}
}

func (ch *StreamChannel) broadcastVideoSample(data []byte, dur time.Duration, isIdr bool) {
	ch.mu.RLock()
	if len(ch.viewers) == 0 {
		ch.mu.RUnlock()
		return
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	sample := media.Sample{Data: cp, Duration: dur}
	for _, sink := range ch.viewers {
		if sink.videoCh == nil || !sink.connected.Load() {
			continue
		}
		if isIdr {
			// Fresh keyframe: flush stale frames if queue is full so peer locks onto clean IDR immediately (R3-06)
			select {
			case sink.videoCh <- sample:
				sink.gotIdr.Store(true)
			default:
				for {
					select {
					case <-sink.videoCh:
					default:
						goto drainedIdr
					}
				}
			drainedIdr:
				select {
				case sink.videoCh <- sample:
					sink.gotIdr.Store(true)
				default:
					sink.gotIdr.Store(false)
				}
			}
			continue
		}
		// Non-keyframe (P-frame): never send orphan P-frames before an IDR or after an overflow drop (R3-06)
		if !sink.gotIdr.Load() {
			continue
		}
		select {
		case sink.videoCh <- sample:
		default:
			// Slow peer overflowed: flush queue and clear gotIdr so peer waits cleanly for next IDR instead of decoding broken GOP
			for {
				select {
				case <-sink.videoCh:
				default:
					goto drainedP
				}
			}
		drainedP:
			sink.gotIdr.Store(false)
		}
	}
	ch.mu.RUnlock()
}

func (ch *StreamChannel) broadcastAudioSample(data []byte, dur time.Duration) {
	ch.mu.RLock()
	if len(ch.viewers) == 0 {
		ch.mu.RUnlock()
		return
	}
	sample := media.Sample{Data: data, Duration: dur}
	for _, sink := range ch.viewers {
		if sink.audioCh == nil || !sink.connected.Load() {
			continue
		}
		select {
		case sink.audioCh <- sample:
		default:
		}
	}
	ch.mu.RUnlock()
}

func (ch *StreamChannel) hasAudioTaps() bool {
	ch.mu.RLock()
	n := len(ch.audioTaps)
	ch.mu.RUnlock()
	return n > 0
}

func (ch *StreamChannel) broadcastTap(data []byte, isIdr bool) {
	ch.mu.RLock()
	if len(ch.taps) == 0 {
		ch.mu.RUnlock()
		return
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	for ts := range ch.taps {
		if isIdr {
			// Fresh keyframe: flush stale frames if full so MSE FFmpeg always locks onto a clean IDR (Phase 3)
			select {
			case ts.ch <- cp:
				ts.gotIdr.Store(true)
			default:
				for {
					select {
					case <-ts.ch:
					default:
						goto drainedTapIdr
					}
				}
			drainedTapIdr:
				select {
				case ts.ch <- cp:
					ts.gotIdr.Store(true)
				default:
					ts.gotIdr.Store(false)
				}
			}
			continue
		}
		// Never feed orphan P-frames into MSE remuxer after a tap queue overflow (prevents green decode crash loop!)
		if !ts.gotIdr.Load() {
			continue
		}
		select {
		case ts.ch <- cp:
		default:
			for {
				select {
				case <-ts.ch:
				default:
					goto drainedTapP
				}
			}
		drainedTapP:
			ts.gotIdr.Store(false)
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
	mu           sync.RWMutex
	channels     map[string]*StreamChannel
	audioChannel *StreamChannel
	sessionsMu   sync.Mutex
	sessions     map[string]func()
	sessionSeq   atomic.Uint64
	api          *webrtc.API
	extApi       *webrtc.API // Ephemeral UDP/TCP API for external Free Public STUN P2P (isolated from LAN UDPMux)
	playoutCfg   *PlayoutDelayConfig
	notifyBase   string
	httpPort     int
	mediaPort    int
	udpConn      *net.UDPConn
	tcpLn        *net.TCPListener
}

func defaultPublicStunServers() []webrtc.ICEServer {
	// 100% free, unlimited public STUN servers — no account, no credit card required!
	return []webrtc.ICEServer{
		{URLs: []string{"stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"}},
	}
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

func buildMediaAndInterceptors(playoutCfg *PlayoutDelayConfig) (*webrtc.MediaEngine, *interceptor.Registry, error) {
	me := &webrtc.MediaEngine{}
	// Register H.264 High, Main, and Constrained Baseline profiles (preference: High -> Main -> Baseline)
	// so modern Android TV / Chrome / Edge / Safari negotiate CABAC + 8x8 DCT High profile while older TVs fall back cleanly
	h264Profiles := []struct {
		pt   webrtc.PayloadType
		fmtp string
	}{
		{102, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032"},
		{100, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d002a"},
		{96, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"},
		{98, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"},
	}
	for _, p := range h264Profiles {
		if err := me.RegisterCodec(webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{
				MimeType:    webrtc.MimeTypeH264,
				ClockRate:   90000,
				SDPFmtpLine: p.fmtp,
			},
			PayloadType: p.pt,
		}, webrtc.RTPCodecTypeVideo); err != nil {
			return nil, nil, err
		}
	}
	// Register H.265 (HEVC) for opt-in high-efficiency 1080p/1440p streaming on compatible browsers (Phase 1D)
	if err := me.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:  webrtc.MimeTypeH265,
			ClockRate: 90000,
		},
		PayloadType: 104,
	}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, nil, err
	}
	if err := me.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   48000,
			Channels:    2,
			SDPFmtpLine: "minptime=10;useinbandfec=1;usedtx=1",
		},
		PayloadType: 111,
	}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, nil, err
	}

	// Register RTP playout-delay extension so browsers disable their jitter buffer!
	if err := me.RegisterHeaderExtension(
		webrtc.RTPHeaderExtensionCapability{URI: playoutDelayURI},
		webrtc.RTPCodecTypeVideo,
	); err != nil {
		return nil, nil, err
	}

	ir := &interceptor.Registry{}
	ir.Add(&PlayoutDelayFactory{cfg: playoutCfg})
	ir.Add(&PacketPacerFactory{})
	if err := webrtc.RegisterDefaultInterceptors(me, ir); err != nil {
		return nil, nil, err
	}
	return me, ir, nil
}

func newEngine(httpPort, mediaPort, maxPlayoutMs int, notifyBase string) (*Engine, error) {
	playoutCfg := newPlayoutDelayConfig(maxPlayoutMs)
	me, ir, err := buildMediaAndInterceptors(playoutCfg)
	if err != nil {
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

	tcpLn, tcpErr := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4zero, Port: mediaPort})
	if tcpErr == nil {
		tcpMux := webrtc.NewICETCPMux(nil, tcpLn, 8)
		se.SetICETCPMux(tcpMux)
	} else {
		log.Printf("[WebRTC] ICE TCP mux disabled on :%d: %v", mediaPort, tcpErr)
	}

	api := webrtc.NewAPI(
		webrtc.WithMediaEngine(me),
		webrtc.WithInterceptorRegistry(ir),
		webrtc.WithSettingEngine(se),
	)

	// Separate ephemeral-socket API with its own MediaEngine + InterceptorRegistry for external Free Public STUN P2P peers
	extMe, extIr, err := buildMediaAndInterceptors(playoutCfg)
	if err != nil {
		_ = udpConn.Close()
		if tcpLn != nil {
			_ = tcpLn.Close()
		}
		return nil, err
	}
	extSe := webrtc.SettingEngine{}
	extSe.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeTCP4})
	extSe.SetInterfaceFilter(func(ifaceName string) bool {
		return !isVirtualIface(ifaceName)
	})
	extSe.SetICETimeouts(12*time.Second, 25*time.Second, 2*time.Second)
	extApi := webrtc.NewAPI(
		webrtc.WithMediaEngine(extMe),
		webrtc.WithInterceptorRegistry(extIr),
		webrtc.WithSettingEngine(extSe),
	)

	audioCh, err := newAudioChannel()
	if err != nil {
		_ = udpConn.Close()
		if tcpLn != nil {
			_ = tcpLn.Close()
		}
		return nil, err
	}

	eng := &Engine{
		channels:     map[string]*StreamChannel{"audio": audioCh},
		audioChannel: audioCh,
		sessions:     make(map[string]func()),
		api:          api,
		extApi:       extApi,
		playoutCfg:   playoutCfg,
		notifyBase:   strings.TrimRight(notifyBase, "/"),
		httpPort:     httpPort,
		mediaPort:    mediaPort,
		udpConn:      udpConn,
		tcpLn:        tcpLn,
	}
	return eng, nil
}

func (e *Engine) Close() {
	e.sessionsMu.Lock()
	cleanups := make([]func(), 0, len(e.sessions))
	for _, fn := range e.sessions {
		cleanups = append(cleanups, fn)
	}
	e.sessions = make(map[string]func())
	e.sessionsMu.Unlock()
	for _, fn := range cleanups {
		fn()
	}
	e.mu.RLock()
	for _, ch := range e.channels {
		ch.mu.Lock()
		if ch.rtpConn != nil {
			_ = ch.rtpConn.Close()
			ch.rtpConn = nil
			ch.rtpPort = 0
		}
		ch.mu.Unlock()
	}
	e.mu.RUnlock()
	if e.udpConn != nil {
		_ = e.udpConn.Close()
	}
	if e.tcpLn != nil {
		_ = e.tcpLn.Close()
	}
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

// Serialized & sequenced per-channel viewer notifications (eliminates async viewer-leave racing past viewer-join, R3-03)
func (e *Engine) notifyViewerEvent(ch *StreamChannel, event string, count int, extCount int, seq uint64) {
	if e.notifyBase == "" || ch == nil {
		return
	}
	ch.notifyMu.Lock()
	defer ch.notifyMu.Unlock()
	if seq < ch.latestNotifySeq.Load() {
		return
	}
	if ch.hadExternal.Load() {
		e.notifyNode(fmt.Sprintf("/internal/%s/%s?count=%d&seq=%d&ext=%d", event, ch.id, count, seq, extCount))
	} else {
		e.notifyNode(fmt.Sprintf("/internal/%s/%s?count=%d&seq=%d", event, ch.id, count, seq))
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

func hasIdrNal(au []byte) bool {
	pos, scLen := findStartCode(au, 0)
	for pos >= 0 && pos+scLen < len(au) {
		if (au[pos+scLen] & 0x1F) == 5 {
			return true
		}
		pos, scLen = findStartCode(au, pos+scLen)
	}
	return false
}

func opusPacketDuration(pkt []byte) time.Duration {
	if len(pkt) == 0 {
		return 20 * time.Millisecond
	}
	toc := pkt[0]
	cfg := toc >> 3
	var frameDur time.Duration
	switch {
	case cfg < 12:
		switch cfg % 4 {
		case 0:
			frameDur = 10 * time.Millisecond
		case 1:
			frameDur = 20 * time.Millisecond
		case 2:
			frameDur = 40 * time.Millisecond
		default:
			frameDur = 60 * time.Millisecond
		}
	case cfg < 16:
		if cfg%2 == 0 {
			frameDur = 10 * time.Millisecond
		} else {
			frameDur = 20 * time.Millisecond
		}
	default:
		switch cfg % 4 {
		case 0:
			frameDur = 2500 * time.Microsecond
		case 1:
			frameDur = 5 * time.Millisecond
		case 2:
			frameDur = 10 * time.Millisecond
		default:
			frameDur = 20 * time.Millisecond
		}
	}
	code := toc & 0x03
	frames := 1
	switch code {
	case 1, 2:
		frames = 2
	case 3:
		if len(pkt) >= 2 {
			m := int(pkt[1] & 0x3F)
			if m > 0 {
				frames = m
			}
		}
	}
	return time.Duration(frames) * frameDur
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

	gen := ch.videoIngestGen.Add(1)
	// Clear cached VPS/SPS/PPS/IDR immediately on ingest generation rollover so resolution/profile changes never serve stale headers (R3-12)
	ch.mu.Lock()
	if ch.rtpConn != nil {
		_ = ch.rtpConn.Close()
		ch.rtpConn = nil
		ch.rtpPort = 0
	}
	ch.codec = "h264"
	ch.vps = nil
	ch.sps = nil
	ch.pps = nil
	ch.lastIDR = nil
	ch.lastIDRAt = time.Time{}
	ch.mu.Unlock()

	fps := 60.0
	if rawFps := strings.TrimSpace(r.URL.Query().Get("fps")); rawFps != "" {
		if parsed, err := strconv.ParseFloat(rawFps, 64); err == nil && parsed >= 1 && parsed <= 240 {
			fps = parsed
		}
	}

	const maxAnnexBBuffer = 8 * 1024 * 1024
	buf := make([]byte, 0, 256*1024)
	tmp := make([]byte, 64*1024)
	au := make([]byte, 0, 128*1024)
	hasVcl := false
	auHasSPS := false
	auHasPPS := false
	pacer := newFramePacer(fps)
	startCode4 := []byte{0x00, 0x00, 0x00, 0x01}

	flushAU := func() {
		if !hasVcl || len(au) == 0 || ch.videoIngestGen.Load() != gen {
			au = au[:0]
			hasVcl = false
			auHasSPS = false
			auHasPPS = false
			return
		}
		now := time.Now()
		dur := pacer.nextDuration(now)
		isIdr := hasIdrNal(au)

		ch.broadcastVideoSample(au, dur, isIdr)
		ch.broadcastTap(au, isIdr)

		ch.mu.Lock()
		ch.lastVideoAt = now
		ch.videoFramesSent++
		ch.videoBytesSent += uint64(len(au))
		ch.lastNominalDur = pacer.nominalDur
		if isIdr && len(au) <= 2*1024*1024 {
			ch.lastIDR = append(ch.lastIDR[:0], au...)
			ch.lastIDRAt = now
		}
		if ch.bpsWindowStart.IsZero() {
			ch.bpsWindowStart = now
		}
		ch.bpsWindowBytes += uint64(len(au))
		if dt := now.Sub(ch.bpsWindowStart); dt >= time.Second {
			ch.liveKbps = int(float64(ch.bpsWindowBytes*8) / (dt.Seconds() * 1000.0))
			ch.bpsWindowStart = now
			ch.bpsWindowBytes = 0
		}
		ch.mu.Unlock()

		au = au[:0]
		hasVcl = false
		auHasSPS = false
		auHasPPS = false
	}

	processNAL := func(nal []byte) {
		if len(nal) == 0 || ch.videoIngestGen.Load() != gen {
			return
		}
		nalType := nal[0] & 0x1F

		// Access Unit boundary detection (ITU-T H.264 7.4.1.2.4)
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
			auHasSPS = true
			return
		}
		if nalType == 8 {
			ch.mu.Lock()
			ch.pps = append(ch.pps[:0], nal...)
			ch.mu.Unlock()
			au = append(au, startCode4...)
			au = append(au, nal...)
			auHasPPS = true
			return
		}
		if nalType == 5 {
			// Ensure both SPS and PPS precede every IDR frame for instant WebRTC mid-stream lock!
			if !hasVcl && (!auHasSPS || !auHasPPS) {
				ch.mu.RLock()
				if !auHasSPS && len(ch.sps) > 0 {
					au = append(au, startCode4...)
					au = append(au, ch.sps...)
					auHasSPS = true
				}
				if !auHasPPS && len(ch.pps) > 0 {
					au = append(au, startCode4...)
					au = append(au, ch.pps...)
					auHasPPS = true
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

	curPos := -1
	curScLen := 0
	scanFrom := 0

	for {
		if ch.videoIngestGen.Load() != gen {
			break
		}
		n, readErr := r.Body.Read(tmp)
		if n > 0 {
			prevLen := len(buf)
			buf = append(buf, tmp[:n]...)
			if curPos < 0 {
				startSearch := prevLen - 3
				if startSearch < 0 {
					startSearch = 0
				}
				curPos, curScLen = findStartCode(buf, startSearch)
				if curPos < 0 {
					// Discard non-start-code prefix to prevent unbounded growth (keep last 3 bytes for split start code)
					if len(buf) > 3 {
						buf = append(buf[:0], buf[len(buf)-3:]...)
					}
					goto checkEOF
				}
				if curPos > 0 {
					buf = append(buf[:0], buf[curPos:]...)
					curPos = 0
				}
				scanFrom = curScLen
			} else if scanFrom < prevLen-3 {
				scanFrom = prevLen - 3
			}

			for curPos >= 0 {
				nextPos, nextSc := findStartCode(buf, scanFrom)
				if nextPos < 0 {
					if curPos > 0 {
						buf = append(buf[:0], buf[curPos:]...)
						curPos = 0
					}
					if len(buf) > maxAnnexBBuffer {
						buf = buf[:0]
						curPos = -1
						curScLen = 0
						scanFrom = 0
					} else {
						scanFrom = len(buf) - 3
						if scanFrom < curScLen {
							scanFrom = curScLen
						}
					}
					break
				}
				nal := buf[curPos+curScLen : nextPos]
				processNAL(nal)
				curPos = nextPos
				curScLen = nextSc
				scanFrom = curPos + curScLen
			}
		}
	checkEOF:
		if readErr != nil {
			if len(buf) >= 4 {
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
		ch = e.audioChannel
	}
	if ch == nil {
		http.Error(w, "audio track unavailable", 500)
		return
	}

	gen := ch.audioIngestGen.Add(1)
	const maxOpusPktBytes = 64 * 1024
	hdr := make([]byte, 27)
	pktBuf := make([]byte, 0, 2048)
	// Wall-clock-locked audio pacer prevents Audio RTP timestamps from ever drifting behind Video RTP
	// during WASAPI silence/DTX gaps (fixes WebRTC StreamSynchronization multi-second video delay!)
	audioPacer := newFramePacer(50.0)
	audioPacer.maxClampDur = 200 * time.Millisecond

	for {
		if ch.audioIngestGen.Load() != gen {
			break
		}
		if _, err := io.ReadFull(r.Body, hdr); err != nil {
			break
		}
		if string(hdr[0:4]) != "OggS" {
			break
		}
		headerType := hdr[5]
		if (headerType & 0x01) == 0 {
			// Fresh packet boundary — discard any orphaned continuation bytes
			pktBuf = pktBuf[:0]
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

		isHead := bytes.HasPrefix(body, []byte("OpusHead"))
		isTags := bytes.HasPrefix(body, []byte("OpusTags"))
		if isHead || isTags || ch.hasAudioTaps() {
			rawPage := make([]byte, 0, 27+numSegs+bodyLen)
			rawPage = append(rawPage, hdr...)
			rawPage = append(rawPage, segTable...)
			rawPage = append(rawPage, body...)
			if isHead {
				ch.mu.Lock()
				ch.oggHeadPage = rawPage
				ch.mu.Unlock()
			} else if isTags {
				ch.mu.Lock()
				ch.oggTagsPage = rawPage
				ch.mu.Unlock()
			} else {
				ch.broadcastAudioTap(rawPage)
			}
		}

		// Extract each individual Opus packet using the Ogg lacing table
		off := 0
		for _, segLen := range segTable {
			n := int(segLen)
			if len(pktBuf)+n > maxOpusPktBytes {
				pktBuf = pktBuf[:0]
				off += n
				continue
			}
			pktBuf = append(pktBuf, body[off:off+n]...)
			off += n
			if n < 255 {
				if len(pktBuf) > 0 && !bytes.HasPrefix(pktBuf, []byte("OpusHead")) && !bytes.HasPrefix(pktBuf, []byte("OpusTags")) {
					out := make([]byte, len(pktBuf))
					copy(out, pktBuf)
					now := time.Now()
					pktDur := opusPacketDuration(out)
					audioPacer.nominalDur = pktDur
					dur := audioPacer.nextDuration(now)
					ch.broadcastAudioSample(out, dur)
					ch.mu.Lock()
					ch.lastAudioAt = now
					ch.audioPktsSent++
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

	// Wait for On-Demand audio encoder to emit live Ogg OpusHead/OpusTags headers (4000ms covers cold WASAPI + Opus wake-up over Tunnel, T-03)
	var headPage, tagsPage []byte
	deadline := time.Now().Add(4000 * time.Millisecond)
	for time.Now().Before(deadline) {
		ch.mu.RLock()
		audioLive := time.Since(ch.lastAudioAt) < 5*time.Second
		if audioLive && len(ch.oggHeadPage) > 0 && len(ch.oggTagsPage) > 0 {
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

	ts := &tapSink{ch: make(chan []byte, 24)}
	ch.mu.Lock()
	ch.taps[ts] = struct{}{}
	totalNow := len(ch.viewers) + len(ch.taps)
	extNow := ch.externalWebRtcCountLocked()
	ch.notifySeq++
	joinSeq := ch.notifySeq
	ch.latestNotifySeq.Store(joinSeq)
	chCodec := ch.codec
	if chCodec == "" {
		chCodec = "h264"
	}
	vps := append([]byte(nil), ch.vps...)
	sps := append([]byte(nil), ch.sps...)
	pps := append([]byte(nil), ch.pps...)
	var cachedIdr []byte
	if len(ch.lastIDR) > 0 && time.Since(ch.lastIDRAt) < 8*time.Second {
		cachedIdr = append([]byte(nil), ch.lastIDR...)
	}
	ch.mu.Unlock()

	// Ensure on-demand encoder wakes up for tap viewers with authoritative count & monotonic seq (R3-03)
	e.notifyViewerEvent(ch, "viewer-join", totalNow, extNow, joinSeq)

	defer func() {
		ch.mu.Lock()
		delete(ch.taps, ts)
		rem := len(ch.viewers) + len(ch.taps)
		extRem := ch.externalWebRtcCountLocked()
		ch.notifySeq++
		leaveSeq := ch.notifySeq
		ch.latestNotifySeq.Store(leaveSeq)
		ch.mu.Unlock()
		go e.notifyViewerEvent(ch, "viewer-leave", rem, extRem, leaveSeq)
	}()

	if chCodec == "h265" {
		w.Header().Set("Content-Type", "video/h265")
	} else {
		w.Header().Set("Content-Type", "video/h264")
	}
	w.Header().Set("X-Video-Codec", chCodec)
	w.Header().Set("Cache-Control", "no-store")
	flusher, _ := w.(http.Flusher)

	gotIdr := false
	if len(cachedIdr) > 0 {
		// Immediately emit cached SPS+PPS+IDR so FFmpeg MSE remuxer aligns video & audio at t=0 (eliminates 0.5-2s startup A/V skew!)
		if _, err := w.Write(cachedIdr); err != nil {
			return
		}
		if flusher != nil {
			flusher.Flush()
		}
		gotIdr = true
		ts.gotIdr.Store(true)
	} else if len(sps) > 0 && len(pps) > 0 {
		sc := []byte{0x00, 0x00, 0x00, 0x01}
		if chCodec == "h265" && len(vps) > 0 {
			_, _ = w.Write(sc)
			_, _ = w.Write(vps)
		}
		_, _ = w.Write(sc)
		_, _ = w.Write(sps)
		_, _ = w.Write(sc)
		_, _ = w.Write(pps)
		if flusher != nil {
			flusher.Flush()
		}
	}

	// Wait for first IDR keyframe if no cached IDR was available (prevents green artifacts!)
	for {
		select {
		case <-r.Context().Done():
			return
		case data := <-ts.ch:
			if !gotIdr {
				if !hasKeyNal(data, chCodec) {
					continue
				}
				gotIdr = true
				ts.gotIdr.Store(true)
			}
			if _, err := w.Write(data); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
	}
}

// ===== WHEP WebRTC Signaling (/{id}/whep & DELETE /{id}/whep/{sessionId}) =====
func (e *Engine) handleWhep(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS, DELETE")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) < 2 || parts[1] != "whep" {
		http.Error(w, "invalid whep path", 404)
		return
	}

	// Support clean WHEP DELETE teardown (eliminates 22s zombie linger!)
	if r.Method == http.MethodDelete {
		if len(parts) >= 3 && parts[2] != "" {
			e.sessionsMu.Lock()
			cleanup := e.sessions[parts[2]]
			delete(e.sessions, parts[2])
			e.sessionsMu.Unlock()
			if cleanup != nil {
				cleanup()
			}
		}
		w.WriteHeader(http.StatusOK)
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	id := parts[0]

	var ch *StreamChannel
	var err error
	if id == "audio" {
		ch = e.audioChannel
	} else {
		ch, err = e.getOrCreateVideoChannel(id)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
	}

	offerBytes, err := io.ReadAll(io.LimitReader(r.Body, 256*1024))
	if err != nil || len(offerBytes) == 0 {
		http.Error(w, "empty SDP offer", 400)
		return
	}

	isExt := r.URL.Query().Get("external") == "1"
	useStun := isExt && r.URL.Query().Get("stun") != "0"
	var pc *webrtc.PeerConnection
	if useStun && e.extApi != nil {
		pc, err = e.extApi.NewPeerConnection(webrtc.Configuration{
			ICEServers: defaultPublicStunServers(),
		})
	} else {
		pc, err = e.api.NewPeerConnection(webrtc.Configuration{ICEServers: nil})
	}
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}

	offerStr := string(offerBytes)
	wantsAudio := strings.Contains(offerStr, "m=audio ")

	sink := &viewerSink{
		pc:         pc,
		isExternal: isExt,
		done:       make(chan struct{}),
	}

	handleRtcp := func(sender *webrtc.RTPSender, isVideo bool) {
		go func() {
			for {
				pkts, _, err := sender.ReadRTCP()
				if err != nil {
					return
				}
				if !isVideo || ch.isAudio {
					continue
				}
				for _, pkt := range pkts {
					switch p := pkt.(type) {
					case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
						ch.pliCount.Add(1)
						// Fast recovery: re-seed cached IDR (<2500ms) on PLI/FIR so Android TV recovers from Wi-Fi loss in <50ms!
						nowMs := time.Now().UnixMilli()
						prevSeed := sink.lastPliSeed.Load()
						if nowMs-prevSeed >= 600 && sink.lastPliSeed.CompareAndSwap(prevSeed, nowMs) {
							ch.mu.RLock()
							fresh := len(ch.lastIDR) > 0 && time.Since(ch.lastIDRAt) < 2500*time.Millisecond
							var cp []byte
							dur := ch.lastNominalDur
							if fresh {
								cp = make([]byte, len(ch.lastIDR))
								copy(cp, ch.lastIDR)
							}
							ch.mu.RUnlock()
							if fresh && sink.videoCh != nil {
								if dur <= 0 {
									dur = 17 * time.Millisecond
								}
								select {
								case sink.videoCh <- media.Sample{Data: cp, Duration: dur}:
									sink.gotIdr.Store(true)
								default:
								}
							}
						}
					case *rtcp.TransportLayerNack:
						ch.nackCount.Add(uint64(len(p.Nacks)))
					case *rtcp.ReceiverReport:
						var maxLoss uint8
						for _, rep := range p.Reports {
							if rep.FractionLost > maxLoss {
								maxLoss = rep.FractionLost
							}
						}
						lossPctX100 := uint32(float64(maxLoss) * 10000.0 / 256.0)
						ch.lossPctX100.Store(lossPctX100)
						// Notify Node (rate-limited every 3s) for congestion telemetry / adaptive bitrate (R3-20)
						nowMs := time.Now().UnixMilli()
						prevAlert := ch.lastRtcpAlertMs.Load()
						if nowMs-prevAlert >= 3000 && ch.lastRtcpAlertMs.CompareAndSwap(prevAlert, nowMs) {
							lossPct := float64(lossPctX100) / 100.0
							go e.notifyNode(fmt.Sprintf("/internal/rtcp-feedback/%s?lossPct=%.2f&pli=%d&nack=%d",
								ch.id, lossPct, ch.pliCount.Load(), ch.nackCount.Load()))
						}
					}
				}
			}
		}()
	}

	if ch.isAudio {
		aTrack, err := webrtc.NewTrackLocalStaticSample(
			webrtc.RTPCodecCapability{
				MimeType:    webrtc.MimeTypeOpus,
				ClockRate:   48000,
				Channels:    2,
				SDPFmtpLine: "minptime=10;useinbandfec=1;usedtx=1",
			},
			"audio-main",
			"lan-extend-audio",
		)
		if err != nil {
			_ = pc.Close()
			http.Error(w, err.Error(), 500)
			return
		}
		sender, err := pc.AddTrack(aTrack)
		if err != nil {
			_ = pc.Close()
			http.Error(w, err.Error(), 500)
			return
		}
		handleRtcp(sender, false)
		sink.audioTrack = aTrack
		sink.audioCh = make(chan media.Sample, 24)
	} else {
		chCodec := ch.getCodec()
		videoMime := webrtc.MimeTypeH264
		if chCodec == "h265" {
			if !strings.Contains(strings.ToUpper(offerStr), "H265/90000") {
				_ = pc.Close()
				w.Header().Set("X-Codec-Mismatch", "h265")
				http.Error(w, "Browser does not advertise WebRTC H.265/HEVC support", http.StatusUnsupportedMediaType)
				return
			}
			videoMime = webrtc.MimeTypeH265
		}
		// Leave SDPFmtpLine empty so Pion negotiates the best mutually supported H.264/H.265 profile!
		vTrack, err := webrtc.NewTrackLocalStaticSample(
			webrtc.RTPCodecCapability{
				MimeType:  videoMime,
				ClockRate: 90000,
			},
			"video-"+id,
			"lan-extend-"+id,
		)
		if err != nil {
			_ = pc.Close()
			http.Error(w, err.Error(), 500)
			return
		}
		sender, err := pc.AddTrack(vTrack)
		if err != nil {
			_ = pc.Close()
			http.Error(w, err.Error(), 500)
			return
		}
		handleRtcp(sender, true)
		sink.videoTrack = vTrack
		sink.videoCh = make(chan media.Sample, 18)

		// Bundle THIS screen's own isolated Opus audio track into the same WebRTC PeerConnection & MediaStream!
		if wantsAudio {
			aTrack, err := webrtc.NewTrackLocalStaticSample(
				webrtc.RTPCodecCapability{
					MimeType:    webrtc.MimeTypeOpus,
					ClockRate:   48000,
					Channels:    2,
					SDPFmtpLine: "minptime=10;useinbandfec=1;usedtx=1",
				},
				"audio-"+id,
				"lan-extend-"+id,
			)
			if err == nil {
				if aSender, err := pc.AddTrack(aTrack); err == nil {
					handleRtcp(aSender, false)
					sink.audioTrack = aTrack
					sink.audioCh = make(chan media.Sample, 24)
				}
			}
		}
	}

	if err := pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  offerStr,
	}); err != nil {
		_ = pc.Close()
		http.Error(w, err.Error(), 400)
		return
	}

	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		_ = pc.Close()
		http.Error(w, err.Error(), 500)
		return
	}

	gatherComplete := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		_ = pc.Close()
		http.Error(w, err.Error(), 500)
		return
	}

	gatherWait := 600 * time.Millisecond
	if useStun {
		gatherWait = 1800 * time.Millisecond
	}
	select {
	case <-gatherComplete:
	case <-time.After(gatherWait):
	}

	ld := pc.LocalDescription()
	if ld == nil {
		_ = pc.Close()
		http.Error(w, "local SDP unavailable", 500)
		return
	}

	sessionId := fmt.Sprintf("s%d", e.sessionSeq.Add(1))
	sink.startWriters()
	totalNow, extNow, joinSeq := ch.addViewer(sink)
	// Wake up On-Demand video encoder OR /wall system audio encoder (R3-02) with authoritative count & monotonic seq!
	e.notifyViewerEvent(ch, "viewer-join", totalNow, extNow, joinSeq)

	var discMu sync.Mutex
	var discTimer *time.Timer
	var initTimer *time.Timer
	var closeOnce sync.Once
	cleanupViewer := func() {
		closeOnce.Do(func() {
			discMu.Lock()
			if discTimer != nil {
				discTimer.Stop()
				discTimer = nil
			}
			if initTimer != nil {
				initTimer.Stop()
				initTimer = nil
			}
			discMu.Unlock()

			e.sessionsMu.Lock()
			delete(e.sessions, sessionId)
			e.sessionsMu.Unlock()

			_ = pc.Close()
			rem, extRem, removed, leaveSeq := ch.removeViewer(pc)
			if removed {
				go e.notifyViewerEvent(ch, "viewer-leave", rem, extRem, leaveSeq)
			}
		})
	}

	e.sessionsMu.Lock()
	e.sessions[sessionId] = cleanupViewer
	e.sessionsMu.Unlock()

	// Guard against zombie peers that never start ICE connectivity checks
	discMu.Lock()
	initTimer = time.AfterFunc(25*time.Second, func() {
		st := pc.ICEConnectionState()
		if st == webrtc.ICEConnectionStateNew || st == webrtc.ICEConnectionStateChecking {
			cleanupViewer()
		}
	})
	discMu.Unlock()

	var seedOnce sync.Once
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateConnected {
			sink.connected.Store(true)
			if !ch.isAudio {
				seedOnce.Do(func() {
					go ch.seedCachedIdr(sink)
				})
			}
		} else if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
			sink.connected.Store(false)
			cleanupViewer()
		}
	})

	pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		switch state {
		case webrtc.ICEConnectionStateConnected, webrtc.ICEConnectionStateCompleted:
			discMu.Lock()
			if discTimer != nil {
				discTimer.Stop()
				discTimer = nil
			}
			if initTimer != nil {
				initTimer.Stop()
				initTimer = nil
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

	w.Header().Set("Content-Type", "application/sdp")
	w.Header().Set("Location", fmt.Sprintf("/%s/whep/%s", id, sessionId))
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write([]byte(ld.SDP))
}

func (e *Engine) handleStats(w http.ResponseWriter, r *http.Request) {
	e.mu.RLock()
	out := make(map[string]any, len(e.channels))
	for id, ch := range e.channels {
		ch.mu.RLock()
		frames := ch.videoFramesSent
		active := time.Since(ch.lastVideoAt) < 3*time.Second
		if ch.isAudio {
			frames = ch.audioPktsSent
			active = time.Since(ch.lastAudioAt) < 3*time.Second
		}
		chCodec := ch.codec
		if chCodec == "" {
			chCodec = "h264"
		}
		out[id] = map[string]any{
			"viewers":       len(ch.viewers) + len(ch.taps),
			"webrtc":        len(ch.viewers),
			"extWebrtc":     ch.externalWebRtcCountLocked(),
			"taps":          len(ch.taps),
			"audioTaps":     len(ch.audioTaps),
			"framesSent":    frames,
			"audioPackets":  ch.audioPktsSent,
			"liveKbps":      ch.liveKbps,
			"active":        active,
			"audioActive":   time.Since(ch.lastAudioAt) < 3*time.Second,
			"codec":         chCodec,
			"rtpIngestPort": ch.rtpPort,
			"pliCount":      ch.pliCount.Load(),
			"nackCount":     ch.nackCount.Load(),
			"lossPct":       float64(ch.lossPctX100.Load()) / 100.0,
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

// DELETE /internal/channel/{id} — removes deleted TV channel from Engine.channels (R3-36)
func (e *Engine) handleChannelDelete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete && r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/internal/channel/"), "/")
	if id == "" || id == "audio" || id == "mirror" {
		http.Error(w, "invalid channel id", http.StatusBadRequest)
		return
	}
	e.mu.Lock()
	ch, existed := e.channels[id]
	if existed {
		delete(e.channels, id)
	}
	e.mu.Unlock()
	if ch != nil {
		ch.videoIngestGen.Add(1)
		ch.audioIngestGen.Add(1)
		ch.mu.Lock()
		if ch.rtpConn != nil {
			_ = ch.rtpConn.Close()
			ch.rtpConn = nil
			ch.rtpPort = 0
		}
		for pc, sink := range ch.viewers {
			sink.stop()
			_ = pc.Close()
		}
		ch.viewers = make(map[*webrtc.PeerConnection]*viewerSink)
		ch.mu.Unlock()
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "deleted": existed})
}

func main() {
	restoreTimer := enableHighResTimer()
	defer restoreTimer()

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
	mux.HandleFunc("/internal/ingest-rtp/", eng.handleRtpIngestSetup)
	mux.HandleFunc("/internal/channel/", eng.handleChannelDelete)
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
