package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

func TestEncodePlayoutDelayExt(t *testing.T) {
	cases := []struct {
		minMs, maxMs int
		want         []byte
	}{
		{0, 0, []byte{0x00, 0x00, 0x00}},
		{0, 40, []byte{0x00, 0x00, 0x04}},
		{0, 60, []byte{0x00, 0x00, 0x06}},
		{0, 120, []byte{0x00, 0x00, 0x0C}},
		{0, 150, []byte{0x00, 0x00, 0x0F}},
		{0, 300, []byte{0x00, 0x00, 0x1E}},
		{0, 3000, []byte{0x00, 0x01, 0x2C}},
		{0, 40950, []byte{0x00, 0x0F, 0xFF}},
		{-10, 999999, []byte{0x00, 0x0F, 0xFF}},
	}
	for _, tc := range cases {
		got := encodePlayoutDelayExt(tc.minMs, tc.maxMs)
		if !bytes.Equal(got, tc.want) {
			t.Errorf("encodePlayoutDelayExt(%d, %d) = %x, want %x", tc.minMs, tc.maxMs, got, tc.want)
		}
	}
}

func TestPlayoutDelayInterceptorLiveUpdate(t *testing.T) {
	cfg := newPlayoutDelayConfig(60)
	fac := &PlayoutDelayFactory{cfg: cfg}
	inter, err := fac.NewInterceptor("test")
	if err != nil {
		t.Fatalf("NewInterceptor failed: %v", err)
	}

	var lastExt []byte
	mockWriter := interceptor.RTPWriterFunc(func(h *rtp.Header, p []byte, a interceptor.Attributes) (int, error) {
		lastExt = append([]byte(nil), h.GetExtension(5)...)
		return len(p), nil
	})

	// Audio stream must be untouched
	audioWriter := inter.BindLocalStream(&interceptor.StreamInfo{
		MimeType:            "audio/opus",
		RTPHeaderExtensions: []interceptor.RTPHeaderExtension{{URI: playoutDelayURI, ID: 5}},
	}, mockWriter)
	_, _ = audioWriter.Write(&rtp.Header{}, []byte{1, 2}, nil)
	if len(lastExt) != 0 {
		t.Fatalf("audio stream unexpectedly received playout-delay extension: %x", lastExt)
	}

	// Video stream receives dynamic playout-delay and reflects live SetMaxMs updates immediately!
	videoWriter := inter.BindLocalStream(&interceptor.StreamInfo{
		MimeType:            "video/H264",
		RTPHeaderExtensions: []interceptor.RTPHeaderExtension{{URI: playoutDelayURI, ID: 5}},
	}, mockWriter)

	for _, tc := range []struct {
		ms   int
		want []byte
	}{
		{60, []byte{0x00, 0x00, 0x06}},
		{120, []byte{0x00, 0x00, 0x0C}},
		{150, []byte{0x00, 0x00, 0x0F}},
		{300, []byte{0x00, 0x00, 0x1E}},
	} {
		cfg.SetMaxMs(tc.ms)
		_, _ = videoWriter.Write(&rtp.Header{}, []byte{1, 2}, nil)
		if !bytes.Equal(lastExt, tc.want) {
			t.Fatalf("after SetMaxMs(%d): got ext %x, want %x", tc.ms, lastExt, tc.want)
		}
	}
}

func TestFramePacerSteadyDespiteArrivalJitter(t *testing.T) {
	p := newFramePacer(60)
	t0 := time.Now()

	// Simulate severe Node/TCP burst jitter (frames arriving in clumps: 2ms, 31ms, 1ms, 32ms...)
	// Average interval is still ~16.67ms.
	deltas := []time.Duration{
		0,
		2 * time.Millisecond,
		31 * time.Millisecond,
		1 * time.Millisecond,
		32 * time.Millisecond,
		3 * time.Millisecond,
		30 * time.Millisecond,
		2 * time.Millisecond,
		31 * time.Millisecond,
		16 * time.Millisecond,
	}
	cur := t0
	fps60 := 60.0
	want := time.Duration(math.Ceil(float64(time.Second) / fps60))
	for i, d := range deltas {
		cur = cur.Add(d)
		got := p.nextDuration(cur)
		if got != want {
			t.Fatalf("frame %d (arrival delta %v): dur = %v, want steady %v", i, d, got, want)
		}
	}
}

func TestFramePacer30FpsAndIdlePauseRecovery(t *testing.T) {
	p := newFramePacer(30)
	cur := time.Now()
	fps30 := 30.0
	want30 := time.Duration(math.Ceil(float64(time.Second) / fps30))

	// Steady 30fps with burst jitter
	for _, d := range []time.Duration{0, 10 * time.Millisecond, 56 * time.Millisecond, 33 * time.Millisecond} {
		cur = cur.Add(d)
		got := p.nextDuration(cur)
		if got != want30 {
			t.Fatalf("30fps jitter frame (delta %v): got %v, want %v", d, got, want30)
		}
	}

	// Simulate 3-second static screen pause
	cur = cur.Add(3 * time.Second)
	pauseDur := p.nextDuration(cur)
	if pauseDur != 100*time.Millisecond {
		t.Fatalf("after 3s idle pause: dur = %v, want clamped 100ms", pauseDur)
	}

	// Resuming immediately at 30fps must snap back to steady 33.33ms with zero residual stutter!
	for i := 0; i < 5; i++ {
		cur = cur.Add(33 * time.Millisecond)
		got := p.nextDuration(cur)
		if got != want30 {
			t.Fatalf("post-pause frame %d: dur = %v, want steady %v", i, got, want30)
		}
	}
}

func TestFramePacerSlowCaptureRateSync(t *testing.T) {
	// Declared 60fps, actual capture runs at 10fps (every 100ms) -> pacer must clamp to ~100ms so A/V doesn't drift 6x!
	p := newFramePacer(60)
	cur := time.Now()
	_ = p.nextDuration(cur) // frame 0
	for i := 1; i <= 5; i++ {
		cur = cur.Add(100 * time.Millisecond)
		got := p.nextDuration(cur)
		if got != 100*time.Millisecond {
			t.Fatalf("slow 10fps frame %d: dur = %v, want 100ms", i, got)
		}
	}
}

func TestFramePacerSlowCaptureZeroDriftVsWallClock(t *testing.T) {
	// Regression: sustained 17fps (58ms) and 39fps (25.6ms) on a 60fps channel must NEVER lose RTP time
	// against wall clock (and Audio RTP clock), preventing Chrome jitterBufferDelay >900ms runaway!
	for _, tc := range []struct {
		name  string
		delta time.Duration
		count int
	}{
		{"17fps_on_60fps", 58 * time.Millisecond, 200},
		{"39fps_on_60fps", 25600 * time.Microsecond, 400},
		{"30fps_on_60fps", 33333 * time.Microsecond, 300},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newFramePacer(60)
			t0 := time.Now()
			cur := t0
			var totalDur time.Duration
			for i := 0; i < tc.count; i++ {
				if i > 0 {
					cur = cur.Add(tc.delta)
				}
				totalDur += p.nextDuration(cur)
			}
			wallElapsed := cur.Sub(t0) + p.nominalDur
			diff := wallElapsed - totalDur
			if diff < 0 {
				diff = -diff
			}
			if diff > 50*time.Millisecond {
				t.Fatalf("%s: RTP timeline drifted %v vs wall clock (wall=%v, rtp=%v)", tc.name, diff, wallElapsed, totalDur)
			}
		})
	}
}

func TestEndToEndWebRtcPlayoutDelayAndSteadyTimestamps(t *testing.T) {
	// Spin up a real Engine on ephemeral port (mediaPort=0 picks an OS-assigned UDP/TCP port!)
	eng, err := newEngine(0, 0, 120, "")
	if err != nil {
		t.Fatalf("newEngine failed: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/ingest/video/", eng.handleVideoIngest)
	mux.HandleFunc("/internal/playout-delay", eng.handlePlayoutDelay)
	mux.HandleFunc("/internal/stats", eng.handleStats)
	mux.HandleFunc("/", eng.handleWhep)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	// 1. Verify GET /internal/playout-delay returns 120
	resp, err := http.Get(ts.URL + "/internal/playout-delay")
	if err != nil {
		t.Fatalf("GET playout-delay failed: %v", err)
	}
	var pdResp map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&pdResp)
	_ = resp.Body.Close()
	if int(pdResp["maxPlayoutMs"].(float64)) != 120 {
		t.Fatalf("initial maxPlayoutMs = %v, want 120", pdResp["maxPlayoutMs"])
	}

	// 2. Create a real client Pion PeerConnection that advertises playout-delay header extension
	clientME := &webrtc.MediaEngine{}
	if err := clientME.RegisterDefaultCodecs(); err != nil {
		t.Fatalf("RegisterDefaultCodecs: %v", err)
	}
	if err := clientME.RegisterHeaderExtension(
		webrtc.RTPHeaderExtensionCapability{URI: playoutDelayURI},
		webrtc.RTPCodecTypeVideo,
	); err != nil {
		t.Fatalf("RegisterHeaderExtension: %v", err)
	}
	clientAPI := webrtc.NewAPI(webrtc.WithMediaEngine(clientME))
	clientPC, err := clientAPI.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("NewPeerConnection: %v", err)
	}
	defer clientPC.Close()

	_, err = clientPC.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{
		Direction: webrtc.RTPTransceiverDirectionRecvonly,
	})
	if err != nil {
		t.Fatalf("AddTransceiver: %v", err)
	}

	var pktMu sync.Mutex
	type recPkt struct {
		ts  uint32
		ext []byte
	}
	var received []recPkt
	gotEnough := make(chan struct{})
	var closeOnce sync.Once

	clientPC.OnTrack(func(track *webrtc.TrackRemote, receiver *webrtc.RTPReceiver) {
		// Find negotiated playout-delay extension ID from receiver parameters
		var pdExtID uint8
		for _, ext := range receiver.GetParameters().HeaderExtensions {
			if ext.URI == playoutDelayURI {
				pdExtID = uint8(ext.ID)
				break
			}
		}
		for {
			pkt, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			var ext []byte
			if pdExtID != 0 {
				ext = append([]byte(nil), pkt.Header.GetExtension(pdExtID)...)
			}
			pktMu.Lock()
			received = append(received, recPkt{ts: pkt.Timestamp, ext: ext})
			n := len(received)
			pktMu.Unlock()
			if n >= 12 {
				closeOnce.Do(func() { close(gotEnough) })
			}
		}
	})

	offer, err := clientPC.CreateOffer(nil)
	if err != nil {
		t.Fatalf("CreateOffer: %v", err)
	}
	gather := webrtc.GatheringCompletePromise(clientPC)
	if err := clientPC.SetLocalDescription(offer); err != nil {
		t.Fatalf("SetLocalDescription: %v", err)
	}
	<-gather

	whepResp, err := http.Post(ts.URL+"/tv1/whep", "application/sdp", bytes.NewBufferString(clientPC.LocalDescription().SDP))
	if err != nil {
		t.Fatalf("POST /tv1/whep failed: %v", err)
	}
	ansBytes, _ := io.ReadAll(whepResp.Body)
	_ = whepResp.Body.Close()
	if whepResp.StatusCode != http.StatusCreated {
		t.Fatalf("WHEP status = %d, body = %s", whepResp.StatusCode, string(ansBytes))
	}
	if err := clientPC.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeAnswer,
		SDP:  string(ansBytes),
	}); err != nil {
		t.Fatalf("SetRemoteDescription: %v", err)
	}

	// Wait for ICE connection
	connected := make(chan struct{})
	var connOnce sync.Once
	clientPC.OnICEConnectionStateChange(func(st webrtc.ICEConnectionState) {
		if st == webrtc.ICEConnectionStateConnected || st == webrtc.ICEConnectionStateCompleted {
			connOnce.Do(func() { close(connected) })
		}
	})
	if clientPC.ICEConnectionState() == webrtc.ICEConnectionStateConnected || clientPC.ICEConnectionState() == webrtc.ICEConnectionStateCompleted {
		connOnce.Do(func() { close(connected) })
	}
	select {
	case <-connected:
	case <-time.After(5 * time.Second):
		t.Fatalf("WebRTC ICE did not connect within 5s (state=%s)", clientPC.ICEConnectionState())
	}

	// 3. Stream synthetic Annex-B H.264 frames at ?fps=30 with jittery write timing
	pr, pw := io.Pipe()
	ingestDone := make(chan error, 1)
	go func() {
		req, _ := http.NewRequest("POST", ts.URL+"/ingest/video/tv1?fps=30", pr)
		r, err := http.DefaultClient.Do(req)
		if err == nil && r != nil {
			_ = r.Body.Close()
		}
		ingestDone <- err
	}()

	// Valid minimal Annex-B NAL units: SPS(7), PPS(8), IDR(5), and non-IDR P-slices(1)
	sc := []byte{0x00, 0x00, 0x00, 0x01}
	sps := append(append([]byte{}, sc...), 0x67, 0x42, 0xe0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xe4)
	pps := append(append([]byte{}, sc...), 0x68, 0xce, 0x38, 0x80)
	idr := append(append([]byte{}, sc...), 0x65, 0x88, 0x84, 0x21, 0xa0, 0x11, 0x22, 0x33)
	pslice := append(append([]byte{}, sc...), 0x41, 0x9a, 0x24, 0x6c, 0x41, 0x55, 0x66, 0x77)

	// First 7 frames at maxPlayoutMs=120 (0x00 0x00 0x0C), with uneven burst delays (5ms vs 55ms)
	_, _ = pw.Write(sps)
	_, _ = pw.Write(pps)
	_, _ = pw.Write(idr)
	for i := 0; i < 6; i++ {
		if i%2 == 0 {
			time.Sleep(5 * time.Millisecond)
		} else {
			time.Sleep(55 * time.Millisecond)
		}
		_, _ = pw.Write(pslice)
	}

	// Live-update maxPlayoutMs to 300 (0x00 0x00 0x1E) mid-stream without reconnecting!
	updResp, err := http.Post(ts.URL+"/internal/playout-delay?maxMs=300", "application/json", nil)
	if err != nil || updResp.StatusCode != 200 {
		t.Fatalf("live playout-delay update failed: err=%v resp=%v", err, updResp)
	}
	_ = updResp.Body.Close()

	// Send 8 more frames after live update
	for i := 0; i < 8; i++ {
		time.Sleep(15 * time.Millisecond)
		_, _ = pw.Write(pslice)
	}
	_ = pw.Close()
	<-ingestDone

	select {
	case <-gotEnough:
	case <-time.After(4 * time.Second):
		t.Fatalf("did not receive expected RTP video packets in time")
	}

	pktMu.Lock()
	snap := append([]recPkt(nil), received...)
	pktMu.Unlock()

	saw120 := false
	saw300 := false
	// Check unique frame timestamps (skip duplicate timestamps from multi-packet frames like SPS+PPS+IDR)
	var uniqueTS []uint32
	for _, p := range snap {
		if bytes.Equal(p.ext, []byte{0x00, 0x00, 0x0C}) {
			saw120 = true
		}
		if bytes.Equal(p.ext, []byte{0x00, 0x00, 0x1E}) {
			saw300 = true
		}
		if len(uniqueTS) == 0 || uniqueTS[len(uniqueTS)-1] != p.ts {
			uniqueTS = append(uniqueTS, p.ts)
		}
	}
	if !saw120 {
		t.Errorf("never saw playout-delay=120ms (00000c) on wire RTP packets")
	}
	if !saw300 {
		t.Errorf("never saw live-updated playout-delay=300ms (00001e) on wire RTP packets")
	}
	if len(uniqueTS) < 8 {
		t.Fatalf("expected >=8 distinct frame timestamps, got %d", len(uniqueTS))
	}
	// At 30fps on 90kHz clock, EVERY frame delta must be exact 3000 ticks despite 5ms/55ms burst jitter!
	for i := 1; i < len(uniqueTS); i++ {
		delta := uniqueTS[i] - uniqueTS[i-1]
		if delta != 3000 {
			t.Errorf("RTP timestamp delta[%d->%d] = %d ticks, want exact 3000 ticks (30fps @ 90kHz)", i-1, i, delta)
		}
	}
	t.Logf("E2E WebRTC verified: %d RTP packets, %d unique frames, exact 3000-tick deltas, live playout-delay 120ms -> 300ms",
		len(snap), len(uniqueTS))
}

func TestMultiSliceFrameMergedIntoSingleAU(t *testing.T) {
	eng, err := newEngine(0, 0, 120, "")
	if err != nil {
		t.Fatalf("newEngine failed: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/ingest/video/", eng.handleVideoIngest)
	mux.HandleFunc("/internal/stats", eng.handleStats)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	sc := []byte{0x00, 0x00, 0x00, 0x01}
	sps := append(append([]byte{}, sc...), 0x67, 0x42, 0xe0, 0x1f)
	pps := append(append([]byte{}, sc...), 0x68, 0xce, 0x38, 0x80)
	// Frame 1: 4 slices (first_mb_in_slice=0 -> 0x88, then continuation slices -> 0x40, 0x20, 0x10)
	idrS0 := append(append([]byte{}, sc...), 0x65, 0x88, 0x01, 0x02)
	idrS1 := append(append([]byte{}, sc...), 0x65, 0x40, 0x03, 0x04)
	idrS2 := append(append([]byte{}, sc...), 0x65, 0x20, 0x05, 0x06)
	idrS3 := append(append([]byte{}, sc...), 0x65, 0x10, 0x07, 0x08)
	// Frame 2: 3 P-slices (first_mb_in_slice=0 -> 0x9a, then continuation slices -> 0x41, 0x22)
	pS0 := append(append([]byte{}, sc...), 0x41, 0x9a, 0x11, 0x12)
	pS1 := append(append([]byte{}, sc...), 0x41, 0x41, 0x13, 0x14)
	pS2 := append(append([]byte{}, sc...), 0x41, 0x22, 0x15, 0x16)

	var stream bytes.Buffer
	for _, b := range [][]byte{sps, pps, idrS0, idrS1, idrS2, idrS3, pS0, pS1, pS2} {
		stream.Write(b)
	}

	resp, err := http.Post(ts.URL+"/ingest/video/tv1?fps=30", "application/octet-stream", &stream)
	if err != nil {
		t.Fatalf("ingest failed: %v", err)
	}
	_ = resp.Body.Close()

	stResp, err := http.Get(ts.URL + "/internal/stats")
	if err != nil {
		t.Fatalf("stats failed: %v", err)
	}
	var st map[string]map[string]any
	_ = json.NewDecoder(stResp.Body).Decode(&st)
	_ = stResp.Body.Close()

	gotFrames := int(st["tv1"]["framesSent"].(float64))
	if gotFrames != 2 {
		t.Fatalf("7 slices across 2 frames produced framesSent=%d, want exact 2", gotFrames)
	}
}

func TestIngestGenResetsCachedSpsPpsIdrAndCachesLargeIdr(t *testing.T) {
	eng, err := newEngine(0, 0, 120, "")
	if err != nil {
		t.Fatalf("newEngine failed: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/ingest/video/", eng.handleVideoIngest)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	sc := []byte{0x00, 0x00, 0x00, 0x01}
	sps1 := append(append([]byte{}, sc...), 0x67, 0x42, 0xe0, 0x1f)
	pps1 := append(append([]byte{}, sc...), 0x68, 0xce, 0x38, 0x80)
	// Build a 700 KB IDR (> old 512 KB cap, <= new 2 MB cap)
	largeIdr := make([]byte, 700*1024)
	copy(largeIdr, sc)
	largeIdr[4] = 0x65
	largeIdr[5] = 0x88
	var stream1 bytes.Buffer
	stream1.Write(sps1)
	stream1.Write(pps1)
	stream1.Write(largeIdr)

	resp, err := http.Post(ts.URL+"/ingest/video/tv1?fps=60", "application/octet-stream", &stream1)
	if err != nil {
		t.Fatalf("ingest 1 failed: %v", err)
	}
	_ = resp.Body.Close()

	ch, _ := eng.getOrCreateVideoChannel("tv1")
	ch.mu.RLock()
	idrLen1 := len(ch.lastIDR)
	spsLen1 := len(ch.sps)
	ppsLen1 := len(ch.pps)
	ch.mu.RUnlock()
	if spsLen1 == 0 || ppsLen1 == 0 || idrLen1 < 700*1024 {
		t.Fatalf("expected large IDR (>512KB) & SPS/PPS cached, got sps=%d pps=%d idr=%d", spsLen1, ppsLen1, idrLen1)
	}

	// Start ingest generation 2 with empty body -> must immediately wipe stale SPS/PPS/IDR from gen 1 (R3-12)
	resp2, err := http.Post(ts.URL+"/ingest/video/tv1?fps=60", "application/octet-stream", bytes.NewReader(nil))
	if err != nil {
		t.Fatalf("ingest 2 failed: %v", err)
	}
	_ = resp2.Body.Close()

	ch.mu.RLock()
	idrLen2 := len(ch.lastIDR)
	spsLen2 := len(ch.sps)
	ppsLen2 := len(ch.pps)
	ch.mu.RUnlock()
	if spsLen2 != 0 || ppsLen2 != 0 || idrLen2 != 0 {
		t.Fatalf("new ingest generation leaked stale headers: sps=%d pps=%d idr=%d", spsLen2, ppsLen2, idrLen2)
	}
}

func TestViewerNotifySequencedAndSkipsSuperseded(t *testing.T) {
	var mu sync.Mutex
	var events []string
	notifySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		events = append(events, r.URL.RequestURI())
		mu.Unlock()
		w.WriteHeader(200)
	}))
	defer notifySrv.Close()

	eng, err := newEngine(0, 0, 120, notifySrv.URL)
	if err != nil {
		t.Fatalf("newEngine failed: %v", err)
	}
	ch, err := eng.getOrCreateVideoChannel("tv1")
	if err != nil {
		t.Fatalf("getOrCreateVideoChannel: %v", err)
	}

	// Simulate rapid join (seq 1) -> leave (seq 2) -> join (seq 3); stale seq 2 delivered after seq 3 must be skipped
	ch.latestNotifySeq.Store(3)
	eng.notifyViewerEvent(ch, "viewer-leave", 0, 0, 2)
	eng.notifyViewerEvent(ch, "viewer-join", 1, 0, 3)

	mu.Lock()
	defer mu.Unlock()
	if len(events) != 1 || events[0] != "/internal/viewer-join/tv1?count=1&seq=3" {
		t.Fatalf("unexpected notify events: %v", events)
	}
}

func TestRtpIngestH264ImmediateFlushOnMarker(t *testing.T) {
	eng, err := newEngine(0, 0, 100, "")
	if err != nil {
		t.Fatalf("newEngine failed: %v", err)
	}
	defer eng.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/internal/ingest-rtp/", eng.handleRtpIngestSetup)
	mux.HandleFunc("/internal/stats", eng.handleStats)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	resp, err := http.Post(ts.URL+"/internal/ingest-rtp/tv1?fps=60&codec=h264", "application/json", nil)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("setup rtp ingest failed: err=%v resp=%v", err, resp)
	}
	var setup struct {
		OK    bool   `json:"ok"`
		Port  int    `json:"port"`
		Codec string `json:"codec"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&setup)
	_ = resp.Body.Close()
	if !setup.OK || setup.Port <= 0 || setup.Codec != "h264" {
		t.Fatalf("unexpected setup response: %+v", setup)
	}

	udp, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: setup.Port})
	if err != nil {
		t.Fatalf("DialUDP failed: %v", err)
	}
	defer udp.Close()

	// Send ONLY 1 frame (SPS + PPS + 2-part FU-A IDR) with Marker=true -> MUST flush immediately with ZERO next frame!
	sendPkt := func(seq uint16, marker bool, payload []byte) {
		raw, err := (&rtp.Packet{
			Header: rtp.Header{
				Version:        2,
				PayloadType:    96,
				SequenceNumber: seq,
				Timestamp:      90000,
				SSRC:           0x11223344,
				Marker:         marker,
			},
			Payload: payload,
		}).Marshal()
		if err != nil {
			t.Fatalf("marshal rtp: %v", err)
		}
		_, _ = udp.Write(raw)
	}
	sendPkt(1, false, []byte{0x67, 0x42, 0xe0, 0x1f})             // SPS
	sendPkt(2, false, []byte{0x68, 0xce, 0x38, 0x80})             // PPS
	sendPkt(3, false, []byte{0x7c, 0x85, 0x88, 0x84, 0x21})       // FU-A start (IDR=5)
	sendPkt(4, true, []byte{0x7c, 0x45, 0xaa, 0xbb, 0xcc, 0xdd})  // FU-A end + Marker=1

	deadline := time.Now().Add(1 * time.Second)
	for time.Now().Before(deadline) {
		stResp, err := http.Get(ts.URL + "/internal/stats")
		if err == nil {
			var st map[string]map[string]any
			_ = json.NewDecoder(stResp.Body).Decode(&st)
			_ = stResp.Body.Close()
			if tv1, ok := st["tv1"]; ok && int(tv1["framesSent"].(float64)) == 1 {
				return
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("expected immediate framesSent=1 after Marker=1 without sending frame 2")
}

func TestRtpIngestH265ImmediateFlushAndCodecCheck(t *testing.T) {
	eng, err := newEngine(0, 0, 100, "")
	if err != nil {
		t.Fatalf("newEngine failed: %v", err)
	}
	defer eng.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/internal/ingest-rtp/", eng.handleRtpIngestSetup)
	mux.HandleFunc("/internal/stats", eng.handleStats)
	mux.HandleFunc("/", eng.handleWhep)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	resp, err := http.Post(ts.URL+"/internal/ingest-rtp/tv2?fps=60&codec=hevc", "application/json", nil)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("setup hevc rtp ingest failed: err=%v resp=%v", err, resp)
	}
	var setup struct {
		Port  int    `json:"port"`
		Codec string `json:"codec"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&setup)
	_ = resp.Body.Close()
	if setup.Codec != "h265" || setup.Port <= 0 {
		t.Fatalf("expected h265 setup, got %+v", setup)
	}

	udp, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: setup.Port})
	if err != nil {
		t.Fatalf("DialUDP failed: %v", err)
	}
	defer udp.Close()

	sendPkt := func(seq uint16, marker bool, payload []byte) {
		raw, _ := (&rtp.Packet{
			Header: rtp.Header{
				Version:        2,
				PayloadType:    96,
				SequenceNumber: seq,
				Timestamp:      180000,
				SSRC:           0x55667788,
				Marker:         marker,
			},
			Payload: payload,
		}).Marshal()
		_, _ = udp.Write(raw)
	}
	// HEVC NAL types: VPS=32 (0x40,0x01), SPS=33 (0x42,0x01), PPS=34 (0x44,0x01), FU(49 -> 0x62,0x01) carrying IDR_W_RADL(19)
	sendPkt(1, false, []byte{0x40, 0x01, 0x0c, 0x01})
	sendPkt(2, false, []byte{0x42, 0x01, 0x01, 0x60})
	sendPkt(3, false, []byte{0x44, 0x01, 0xc1, 0x73})
	sendPkt(4, false, []byte{0x62, 0x01, 0x80 | 19, 0x11, 0x22}) // FU start (type 19)
	sendPkt(5, true, []byte{0x62, 0x01, 0x40 | 19, 0x33, 0x44})  // FU end + M=1

	deadline := time.Now().Add(1 * time.Second)
	gotFrame := false
	for time.Now().Before(deadline) {
		stResp, err := http.Get(ts.URL + "/internal/stats")
		if err == nil {
			var st map[string]map[string]any
			_ = json.NewDecoder(stResp.Body).Decode(&st)
			_ = stResp.Body.Close()
			if tv2, ok := st["tv2"]; ok && int(tv2["framesSent"].(float64)) == 1 && tv2["codec"] == "h265" {
				gotFrame = true
				break
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !gotFrame {
		t.Fatalf("expected immediate HEVC framesSent=1 and codec=h265")
	}

	// Verify H.264-only WHEP offer receives 415 + X-Codec-Mismatch: h265
	h264Offer := "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n"
	wResp, err := http.Post(ts.URL+"/tv2/whep", "application/sdp", bytes.NewBufferString(h264Offer))
	if err != nil {
		t.Fatalf("POST /tv2/whep failed: %v", err)
	}
	_ = wResp.Body.Close()
	if wResp.StatusCode != http.StatusUnsupportedMediaType || wResp.Header.Get("X-Codec-Mismatch") != "h265" {
		t.Fatalf("expected 415 + X-Codec-Mismatch=h265, got status=%d hdr=%q", wResp.StatusCode, wResp.Header.Get("X-Codec-Mismatch"))
	}
}

func TestBroadcastVideoSampleOverflowClearsGotIdr(t *testing.T) {
	ch, _ := newVideoChannel("tv1")
	sink := &viewerSink{
		videoCh: make(chan media.Sample, 2),
		done:    make(chan struct{}),
	}
	// Pre-DTLS viewer (connected=false) must NOT receive frames or poison gotIdr before PeerConnectionStateConnected!
	ch.mu.Lock()
	pc, _ := webrtc.NewPeerConnection(webrtc.Configuration{})
	defer pc.Close()
	sink.pc = pc
	ch.viewers[pc] = sink
	ch.mu.Unlock()

	ch.broadcastVideoSample([]byte{0x00, 0x00, 0x00, 0x01, 0x65}, 16*time.Millisecond, true)
	if sink.gotIdr.Load() || len(sink.videoCh) != 0 {
		t.Fatalf("pre-connected sink must NOT poison gotIdr before DTLS connects")
	}

	sink.connected.Store(true)
	sink.gotIdr.Store(true)

	// Fill queue with 2 P-frames
	ch.broadcastVideoSample([]byte{0x00, 0x00, 0x00, 0x01, 0x41}, 16*time.Millisecond, false)
	ch.broadcastVideoSample([]byte{0x00, 0x00, 0x00, 0x01, 0x41}, 16*time.Millisecond, false)
	if len(sink.videoCh) != 2 || !sink.gotIdr.Load() {
		t.Fatalf("expected full queue with gotIdr=true")
	}

	// 3rd P-frame overflows -> must flush queue & clear gotIdr so broken mid-GOP P-frames are NOT sent (R3-06)
	ch.broadcastVideoSample([]byte{0x00, 0x00, 0x00, 0x01, 0x41}, 16*time.Millisecond, false)
	if sink.gotIdr.Load() || len(sink.videoCh) != 0 {
		t.Fatalf("overflow P-frame must flush queue & clear gotIdr, got gotIdr=%v len=%d", sink.gotIdr.Load(), len(sink.videoCh))
	}

	// Subsequent P-frame must be dropped while waiting for IDR
	ch.broadcastVideoSample([]byte{0x00, 0x00, 0x00, 0x01, 0x41}, 16*time.Millisecond, false)
	if len(sink.videoCh) != 0 {
		t.Fatalf("orphan P-frame must be skipped while gotIdr=false")
	}

	// Fresh IDR re-locks gotIdr=true cleanly
	ch.broadcastVideoSample([]byte{0x00, 0x00, 0x00, 0x01, 0x65}, 16*time.Millisecond, true)
	if !sink.gotIdr.Load() || len(sink.videoCh) != 1 {
		t.Fatalf("fresh IDR must restore gotIdr=true and enqueue frame, got gotIdr=%v len=%d", sink.gotIdr.Load(), len(sink.videoCh))
	}
	_ = fmt.Sprintf("verified")
}

func TestChannelDeleteRemovesDeletedScreen(t *testing.T) {
	eng, err := newEngine(0, 0, 100, "")
	if err != nil {
		t.Fatalf("newEngine failed: %v", err)
	}
	defer eng.Close()
	_, _ = eng.getOrCreateVideoChannel("tv9")

	mux := http.NewServeMux()
	mux.HandleFunc("/internal/channel/", eng.handleChannelDelete)
	mux.HandleFunc("/internal/stats", eng.handleStats)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	req, _ := http.NewRequest(http.MethodDelete, ts.URL+"/internal/channel/tv9", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("DELETE /internal/channel/tv9 failed: err=%v resp=%v", err, resp)
	}
	_ = resp.Body.Close()

	stResp, _ := http.Get(ts.URL + "/internal/stats")
	var st map[string]any
	_ = json.NewDecoder(stResp.Body).Decode(&st)
	_ = stResp.Body.Close()
	if _, exists := st["tv9"]; exists {
		t.Fatalf("tv9 still present in /internal/stats after channel delete")
	}
}

func TestBroadcastTapOverflowResyncsOnIdr(t *testing.T) {
	ch, _ := newVideoChannel("tv1")
	ts := &tapSink{ch: make(chan []byte, 2)}
	ts.gotIdr.Store(true)
	ch.mu.Lock()
	ch.taps[ts] = struct{}{}
	ch.mu.Unlock()

	ch.broadcastTap([]byte{0x00, 0x00, 0x00, 0x01, 0x41}, false)
	ch.broadcastTap([]byte{0x00, 0x00, 0x00, 0x01, 0x41}, false)
	if len(ts.ch) != 2 || !ts.gotIdr.Load() {
		t.Fatalf("expected full tap queue with gotIdr=true")
	}

	ch.broadcastTap([]byte{0x00, 0x00, 0x00, 0x01, 0x41}, false)
	if ts.gotIdr.Load() || len(ts.ch) != 0 {
		t.Fatalf("expected tap overflow to clear gotIdr and flush queue, got gotIdr=%v len=%d", ts.gotIdr.Load(), len(ts.ch))
	}

	ch.broadcastTap([]byte{0x00, 0x00, 0x00, 0x01, 0x41}, false)
	if len(ts.ch) != 0 {
		t.Fatalf("expected orphan P-frame to be skipped while tap awaits IDR")
	}

	ch.broadcastTap([]byte{0x00, 0x00, 0x00, 0x01, 0x65}, true)
	if !ts.gotIdr.Load() || len(ts.ch) != 1 {
		t.Fatalf("expected fresh IDR to re-lock tap sink, got gotIdr=%v len=%d", ts.gotIdr.Load(), len(ts.ch))
	}
}

func TestExternalWhepTracksExtWebRtc(t *testing.T) {
	var events []string
	var evMu sync.Mutex
	notifySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evMu.Lock()
		events = append(events, r.URL.RequestURI())
		evMu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer notifySrv.Close()

	eng, err := newEngine(0, 0, 120, notifySrv.URL)
	if err != nil {
		t.Fatalf("newEngine failed: %v", err)
	}
	defer eng.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/internal/stats", eng.handleStats)
	mux.HandleFunc("/", eng.handleWhep)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	clientPc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("client NewPeerConnection failed: %v", err)
	}
	defer clientPc.Close()
	_, _ = clientPc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
	offer, err := clientPc.CreateOffer(nil)
	if err != nil {
		t.Fatalf("CreateOffer failed: %v", err)
	}
	_ = clientPc.SetLocalDescription(offer)

	resp, err := http.Post(ts.URL+"/tv1/whep?external=1&stun=0", "application/sdp", bytes.NewBufferString(offer.SDP))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST external whep failed: err=%v resp=%v", err, resp)
	}
	loc := resp.Header.Get("Location")
	_ = resp.Body.Close()

	stResp, _ := http.Get(ts.URL + "/internal/stats")
	var st map[string]map[string]any
	_ = json.NewDecoder(stResp.Body).Decode(&st)
	_ = stResp.Body.Close()
	if int(st["tv1"]["extWebrtc"].(float64)) != 1 {
		t.Fatalf("expected extWebrtc=1, got %v", st["tv1"]["extWebrtc"])
	}

	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+loc, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE whep failed: err=%v resp=%v", err, delResp)
	}
	_ = delResp.Body.Close()

	time.Sleep(100 * time.Millisecond)
	evMu.Lock()
	defer evMu.Unlock()
	if len(events) < 2 || !strings.Contains(events[0], "&ext=1") || !strings.Contains(events[len(events)-1], "&ext=0") {
		t.Fatalf("expected sequenced external viewer callbacks with &ext=1 and &ext=0, got %v", events)
	}
}
