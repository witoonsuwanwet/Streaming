package main

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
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
	if pauseDur != 250*time.Millisecond {
		t.Fatalf("after 3s idle pause: dur = %v, want clamped 250ms", pauseDur)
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
