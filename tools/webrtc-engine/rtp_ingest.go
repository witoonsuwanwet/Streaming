package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/pion/rtp"
)

func normalizeVideoCodec(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "h265", "hevc", "hevc_nvenc", "hevc_amf", "hevc_qsv":
		return "h265"
	default:
		return "h264"
	}
}

func isHevcKeyNalType(nalType byte) bool {
	// BLA/IDR/CRA IRAP NAL units (16..21)
	return nalType >= 16 && nalType <= 21
}

func isHevcVclNalType(nalType byte) bool {
	return nalType <= 31
}

func hasKeyNal(au []byte, codec string) bool {
	if codec != "h265" {
		return hasIdrNal(au)
	}
	pos, scLen := findStartCode(au, 0)
	for pos >= 0 && pos+scLen < len(au) {
		nalType := (au[pos+scLen] >> 1) & 0x3F
		if isHevcKeyNalType(nalType) {
			return true
		}
		pos, scLen = findStartCode(au, pos+scLen)
	}
	return false
}

// POST /internal/ingest-rtp/{id}?fps=60&codec=h264|h265
// Allocates a dedicated loopback UDP socket for FFmpeg `-f rtp rtp://127.0.0.1:<port>`.
// RTP Marker bit M=1 emits each Access Unit immediately with 0ms next-frame wait (-16.67ms vs Annex-B pipe, R3-22).
func (e *Engine) handleRtpIngestSetup(w http.ResponseWriter, r *http.Request) {
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/internal/ingest-rtp/"), "/")
	if id == "" {
		http.Error(w, "missing id", http.StatusBadRequest)
		return
	}

	if r.Method == http.MethodDelete {
		e.mu.RLock()
		ch := e.channels[id]
		e.mu.RUnlock()
		if ch != nil {
			ch.videoIngestGen.Add(1)
			ch.mu.Lock()
			if ch.rtpConn != nil {
				_ = ch.rtpConn.Close()
				ch.rtpConn = nil
				ch.rtpPort = 0
			}
			ch.mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	ch, err := e.getOrCreateVideoChannel(id)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	fps := 60.0
	if rawFps := strings.TrimSpace(r.URL.Query().Get("fps")); rawFps != "" {
		if parsed, err := strconv.ParseFloat(rawFps, 64); err == nil && parsed >= 1 && parsed <= 240 {
			fps = parsed
		}
	}
	codec := normalizeVideoCodec(r.URL.Query().Get("codec"))

	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		http.Error(w, fmt.Sprintf("listen loopback RTP UDP failed: %v", err), http.StatusInternalServerError)
		return
	}
	_ = conn.SetReadBuffer(4 * 1024 * 1024)
	port := conn.LocalAddr().(*net.UDPAddr).Port

	gen := ch.videoIngestGen.Add(1)
	ch.mu.Lock()
	if ch.rtpConn != nil {
		_ = ch.rtpConn.Close()
	}
	ch.rtpConn = conn
	ch.rtpPort = port
	ch.codec = codec
	ch.vps = nil
	ch.sps = nil
	ch.pps = nil
	ch.lastIDR = nil
	ch.lastIDRAt = time.Time{}
	ch.mu.Unlock()

	go e.serveRtpVideoIngest(ch, conn, gen, fps, codec)

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":    true,
		"port":  port,
		"gen":   gen,
		"codec": codec,
	})
}

func (e *Engine) serveRtpVideoIngest(ch *StreamChannel, conn *net.UDPConn, gen uint64, fps float64, codec string) {
	defer func() {
		_ = conn.Close()
		ch.mu.Lock()
		if ch.rtpConn == conn {
			ch.rtpConn = nil
			ch.rtpPort = 0
		}
		ch.mu.Unlock()
	}()

	startCode4 := []byte{0x00, 0x00, 0x00, 0x01}
	pktBuf := make([]byte, 65536)
	au := make([]byte, 0, 128*1024)
	fuBuf := make([]byte, 0, 128*1024)
	fuActive := false
	hasVcl := false
	auHasVPS := false
	auHasSPS := false
	auHasPPS := false
	var curTS uint32
	hasTS := false
	pacer := newFramePacer(fps)

	flushAU := func() {
		if !hasVcl || len(au) == 0 || ch.videoIngestGen.Load() != gen {
			au = au[:0]
			hasVcl = false
			auHasVPS = false
			auHasSPS = false
			auHasPPS = false
			return
		}
		now := time.Now()
		dur := pacer.nextDuration(now)
		isKey := hasKeyNal(au, codec)

		ch.broadcastVideoSample(au, dur, isKey)
		ch.broadcastTap(au, isKey)

		ch.mu.Lock()
		ch.lastVideoAt = now
		ch.videoFramesSent++
		ch.videoBytesSent += uint64(len(au))
		ch.lastNominalDur = pacer.nominalDur
		if isKey && len(au) <= 2*1024*1024 {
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
		auHasVPS = false
		auHasSPS = false
		auHasPPS = false
	}

	appendNal := func(nal []byte) {
		if len(nal) == 0 || ch.videoIngestGen.Load() != gen {
			return
		}
		if codec == "h265" {
			if len(nal) < 2 {
				return
			}
			nalType := (nal[0] >> 1) & 0x3F
			switch nalType {
			case 32: // VPS
				ch.mu.Lock()
				ch.vps = append(ch.vps[:0], nal...)
				ch.mu.Unlock()
				au = append(au, startCode4...)
				au = append(au, nal...)
				auHasVPS = true
				return
			case 33: // SPS
				ch.mu.Lock()
				ch.sps = append(ch.sps[:0], nal...)
				ch.mu.Unlock()
				au = append(au, startCode4...)
				au = append(au, nal...)
				auHasSPS = true
				return
			case 34: // PPS
				ch.mu.Lock()
				ch.pps = append(ch.pps[:0], nal...)
				ch.mu.Unlock()
				au = append(au, startCode4...)
				au = append(au, nal...)
				auHasPPS = true
				return
			}
			if isHevcKeyNalType(nalType) && !hasVcl && (!auHasVPS || !auHasSPS || !auHasPPS) {
				ch.mu.RLock()
				if !auHasVPS && len(ch.vps) > 0 {
					au = append(au, startCode4...)
					au = append(au, ch.vps...)
					auHasVPS = true
				}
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
			if isHevcVclNalType(nalType) {
				hasVcl = true
			}
			return
		}

		// H.264 NAL handling
		nalType := nal[0] & 0x1F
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
		if nalType == 5 && !hasVcl && (!auHasSPS || !auHasPPS) {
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
		if nalType >= 1 && nalType <= 5 {
			hasVcl = true
		}
	}

	var pkt rtp.Packet
	for {
		if ch.videoIngestGen.Load() != gen {
			return
		}
		n, _, err := conn.ReadFromUDP(pktBuf)
		if err != nil {
			return
		}
		if ch.videoIngestGen.Load() != gen {
			return
		}
		if err := pkt.Unmarshal(pktBuf[:n]); err != nil || len(pkt.Payload) == 0 {
			continue
		}

		// If RTP timestamp advanced without seeing M=1 on previous frame, flush previous AU cleanly
		if hasTS && pkt.Timestamp != curTS {
			fuActive = false
			fuBuf = fuBuf[:0]
			if hasVcl {
				flushAU()
			}
		}
		curTS = pkt.Timestamp
		hasTS = true

		pl := pkt.Payload
		if codec == "h265" {
			if len(pl) < 2 {
				continue
			}
			nalType := (pl[0] >> 1) & 0x3F
			switch {
			case nalType <= 47: // Single NAL unit (RFC 7798 4.4.1)
				fuActive = false
				fuBuf = fuBuf[:0]
				appendNal(pl)
			case nalType == 48: // Aggregation Packet AP (RFC 7798 4.4.2)
				fuActive = false
				fuBuf = fuBuf[:0]
				off := 2
				for off+2 <= len(pl) {
					sz := int(binary.BigEndian.Uint16(pl[off : off+2]))
					off += 2
					if sz <= 0 || off+sz > len(pl) {
						break
					}
					appendNal(pl[off : off+sz])
					off += sz
				}
			case nalType == 49: // Fragmentation Unit FU (RFC 7798 4.4.3)
				if len(pl) < 3 {
					continue
				}
				fuHdr := pl[2]
				startBit := (fuHdr & 0x80) != 0
				endBit := (fuHdr & 0x40) != 0
				fuType := fuHdr & 0x3F
				if startBit {
					fuBuf = fuBuf[:0]
					h0 := (pl[0] & 0x81) | (fuType << 1)
					h1 := pl[1]
					fuBuf = append(fuBuf, h0, h1)
					fuBuf = append(fuBuf, pl[3:]...)
					fuActive = true
				} else if fuActive {
					fuBuf = append(fuBuf, pl[3:]...)
				}
				if endBit && fuActive {
					appendNal(fuBuf)
					fuBuf = fuBuf[:0]
					fuActive = false
				}
			}
		} else {
			// RFC 6184 H.264 depacketizer
			nalType := pl[0] & 0x1F
			switch {
			case nalType >= 1 && nalType <= 23: // Single NAL unit
				fuActive = false
				fuBuf = fuBuf[:0]
				appendNal(pl)
			case nalType == 24: // STAP-A
				fuActive = false
				fuBuf = fuBuf[:0]
				off := 1
				for off+2 <= len(pl) {
					sz := int(binary.BigEndian.Uint16(pl[off : off+2]))
					off += 2
					if sz <= 0 || off+sz > len(pl) {
						break
					}
					appendNal(pl[off : off+sz])
					off += sz
				}
			case nalType == 28: // FU-A
				if len(pl) < 2 {
					continue
				}
				fuHdr := pl[1]
				startBit := (fuHdr & 0x80) != 0
				endBit := (fuHdr & 0x40) != 0
				if startBit {
					fuBuf = fuBuf[:0]
					rebuiltHdr := (pl[0] & 0xE0) | (fuHdr & 0x1F)
					fuBuf = append(fuBuf, rebuiltHdr)
					fuBuf = append(fuBuf, pl[2:]...)
					fuActive = true
				} else if fuActive {
					fuBuf = append(fuBuf, pl[2:]...)
				}
				if endBit && fuActive {
					appendNal(fuBuf)
					fuBuf = fuBuf[:0]
					fuActive = false
				}
			}
		}

		// Marker bit M=1 marks the exact end of the Access Unit -> emit immediately with 0ms extra delay!
		if pkt.Marker && hasVcl {
			flushAU()
		}
	}
}
