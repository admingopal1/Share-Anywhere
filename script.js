/* Share Anywhere: WebRTC peer-to-peer file transfer client. */
(() => {
  const SIGNAL_URL = window.SHARE_SIGNALING_URL || "";
  const CHUNK_SIZE = 64 * 1024;
  const STUN_ONLY = [{ urls: "stun:stun.l.google.com:19302" }];
  const tabs = document.querySelectorAll(".tab");
  const sendPanel = document.getElementById("send-panel");
  const receivePanel = document.getElementById("receive-panel");
  const fileInput = document.getElementById("file-input");
  const selected = document.getElementById("selected-files");
  const sendButton = document.getElementById("send-button");
  const receiveButton = document.getElementById("receive-button");
  const codeInputs = [...document.querySelectorAll(".code-inputs input")];
  let files = [];
  let role = "";
  let socket = null;
  let pc = null;
  let channel = null;
  let remoteCandidates = [];
  let pendingSignals = [];
  let turnStatus = "TURN status not checked";
  let roomCode = "";
  let receivedFile = null;
  let transferBusy = false;
  let diagnostics = [];
  let lastStatus = {};
  const candidateCounts = { local: { host: 0, srflx: 0, relay: 0, prflx: 0, unknown: 0 }, remote: { host: 0, srflx: 0, relay: 0, prflx: 0, unknown: 0 }, remoteAddErrors: 0 };
  function resetCandidateCounts() {
    for (const side of ["local", "remote"]) for (const type of ["host", "srflx", "relay", "prflx", "unknown"]) candidateCounts[side][type] = 0;
    candidateCounts.remoteAddErrors = 0;
  }
  function candidateSummary() {
    const fmt = x => "host=" + x.host + ", srflx=" + x.srflx + ", relay=" + x.relay + ", prflx=" + x.prflx + ", unknown=" + x.unknown;
    return "Local ICE: " + fmt(candidateCounts.local) + " | Remote ICE: " + fmt(candidateCounts.remote) + " | Remote add errors=" + candidateCounts.remoteAddErrors;
  }
  function noteDiagnostic(message) {
    diagnostics.push(new Date().toLocaleTimeString() + " " + message);
    diagnostics = diagnostics.slice(-8);
    const id = role === "sender" ? "send-notice" : "receive-notice";
    const el = document.getElementById(id);
    if (el && lastStatus[id]) el.textContent = lastStatus[id] + "\nDiagnostics: " + diagnostics.join(" | ");
  }

  function notice(id, message, isError = false) {
    const el = document.getElementById(id);
    lastStatus[id] = message;
    el.textContent = message + (diagnostics.length ? "\nDiagnostics: " + diagnostics.join(" | ") : "");
    el.classList.toggle("error", isError);
  }
  function setProgress(which, label, percent) {
    document.getElementById(which + "-progress").classList.remove("hidden");
    document.getElementById(which + "-progress-label").textContent = label;
    document.getElementById(which + "-progress-percent").textContent = Math.round(percent) + "%";
    document.getElementById(which + "-progress-bar").style.width = Math.max(0, Math.min(100, percent)) + "%";
  }
  function showSession(which, html) {
    const el = document.getElementById(which + "-session");
    el.innerHTML = html;
    el.classList.remove("hidden");
  }
  function makeCode() {
    const bytes = new Uint32Array(1);
    crypto.getRandomValues(bytes);
    return String(bytes[0] % 1000000).padStart(6, "0");
  }
  function sendSignal(payload) {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  }
  function openSocket(nextRole, code) {
    return new Promise((resolve, reject) => {
      if (!SIGNAL_URL || !SIGNAL_URL.startsWith("wss://")) {
        reject(new Error("Signaling backend abhi configure nahi hai. Cloudflare Worker URL config.js mein add karna hoga."));
        return;
      }
      const url = new URL(SIGNAL_URL);
      url.searchParams.set("code", code);
      url.searchParams.set("role", nextRole);
      socket = new WebSocket(url.toString());
      const timeout = setTimeout(() => reject(new Error("Connection timeout. Please try again.")), 12000);
      socket.addEventListener("open", () => { clearTimeout(timeout); noteDiagnostic("Signaling WebSocket OPEN (" + nextRole + ")"); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timeout); noteDiagnostic("Signaling WebSocket ERROR"); reject(new Error("Signaling server se connection nahi ho paya.")); }, { once: true });
      socket.addEventListener("close", event => noteDiagnostic("Signaling WebSocket CLOSED code=" + event.code + (event.reason ? " reason=" + event.reason : "")));
      socket.addEventListener("message", event => handleSignal(event.data));
      socket.addEventListener("close", () => {
        if (pc && pc.connectionState !== "connected") notice(nextRole === "sender" ? "send-notice" : "receive-notice", "Connection closed. Please start again.", true);
      });
    });
  }
  async function createPeerConnection() {
    let iceServers = STUN_ONLY;
    try {
      const endpoint = new URL(SIGNAL_URL);
      endpoint.protocol = "https:";
      endpoint.pathname = "/turn-credentials";
      endpoint.search = "";
      endpoint.searchParams.set("code", roomCode);
      const response = await fetch(endpoint.toString(), { cache: "no-store" });
      let data = {};
      try { data = await response.json(); } catch {}
      if (!response.ok) throw new Error("TURN credentials unavailable (HTTP " + response.status + "): " + (data.error || data.message || "Worker returned an unspecified error"));

      if (!Array.isArray(data.iceServers) || !data.iceServers.length) throw new Error("Invalid TURN credentials response");
      iceServers = data.iceServers;
      const turnEntry = iceServers.find(server => server.username && server.credential && server.urls);
      if (!turnEntry) throw new Error("Turnix response has no authenticated TURN server entry");
      turnStatus = "TURN credentials loaded; TURN URLs=" + (Array.isArray(turnEntry.urls) ? turnEntry.urls.length : 1) + "; expiry=" + data.expiresAt;
      noteDiagnostic(turnStatus);
    } catch (error) {
      turnStatus = "TURN unavailable; STUN-only fallback: " + error.message;
      noteDiagnostic(turnStatus);
    }
    noteDiagnostic("PeerConnection created; ICE server entries=" + iceServers.length + "; policy=all");
    pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: "all" });
    pc.onicegatheringstatechange = () => noteDiagnostic("ICE gathering=" + pc.iceGatheringState);
    pc.oniceconnectionstatechange = () => noteDiagnostic("ICE connection=" + pc.iceConnectionState);
    pc.onicecandidate = event => {
      if (event.candidate) {
        const match = / typ (host|srflx|relay|prflx) /.exec(event.candidate.candidate);
        const type = match ? match[1] : "unknown";
        candidateCounts.local[type]++;
        noteDiagnostic("Local ICE candidate=" + type);
        sendSignal({ type: "ice", candidate: event.candidate });
      } else noteDiagnostic("ICE candidate gathering complete; " + candidateSummary());
    };
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      const id = role === "sender" ? "send-notice" : "receive-notice";
      noteDiagnostic("Peer connection=" + state);
      if (state === "connected") notice(id, "Devices connected. Direct transfer is ready.");
      if (state === "failed") notice(id, "Direct connection failed. " + candidateSummary() + " | " + turnStatus, true);
      if (state === "disconnected") notice(id, "Connection interrupted. Keep both devices online.", true);
    };
    if (role === "sender") {
      channel = pc.createDataChannel("share-anywhere-files");
      configureSenderChannel(channel);
    } else {
      pc.ondatachannel = event => { channel = event.channel; configureReceiverChannel(channel); };
    }
    const queued = pendingSignals;
    pendingSignals = [];
    for (const raw of queued) await handleSignal(raw);
  }
  async function startOffer() {
    if (!pc || pc.signalingState !== "stable") return;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendSignal({ type: "offer", description: pc.localDescription });
  }
  async function handleSignal(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { noteDiagnostic("Received invalid signaling message"); return; }
    noteDiagnostic("Signaling message received=" + (msg.type || "unknown"));
    if (!pc && ["offer", "answer", "ice"].includes(msg.type)) {
      pendingSignals.push(raw);
      noteDiagnostic("Queued negotiation message until peer connection is ready");
      return;
    }
    const noticeId = role === "sender" ? "send-notice" : "receive-notice";
    if (msg.type === "peer-joined" && role === "sender") {
      notice(noticeId, "Receiver joined. Establishing secure device connection…");
      try { await startOffer(); } catch (e) { notice(noticeId, e.message, true); }
    } else if (msg.type === "offer" && role === "receiver") {
      try {
        await pc.setRemoteDescription(msg.description);
        for (const candidate of remoteCandidates) await pc.addIceCandidate(candidate);
        remoteCandidates = [];
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendSignal({ type: "answer", description: pc.localDescription });
      } catch (e) { notice(noticeId, "Could not establish connection: " + e.message, true); }
    } else if (msg.type === "answer" && role === "sender") {
      try {
        await pc.setRemoteDescription(msg.description);
        for (const candidate of remoteCandidates) await pc.addIceCandidate(candidate);
        remoteCandidates = [];
      } catch (e) { notice(noticeId, "Connection negotiation failed: " + e.message, true); }
    } else if (msg.type === "ice" && msg.candidate) {
      if (pc && pc.remoteDescription) {
        try {
          await pc.addIceCandidate(msg.candidate);
          const match = / typ (host|srflx|relay|prflx) /.exec(msg.candidate.candidate || "");
          candidateCounts.remote[match ? match[1] : "unknown"]++;
        } catch (e) { candidateCounts.remoteAddErrors++; noteDiagnostic("Remote ICE add failed: " + e.message); }
      } else remoteCandidates.push(msg.candidate);
    } else if (msg.type === "room-full" || msg.type === "room-missing" || msg.type === "room-expired" || msg.type === "error") {
      notice(noticeId, msg.message || "This sharing room is unavailable.", true);
      closeSession();
    } else if (msg.type === "waiting" && role === "sender") {
      notice(noticeId, "Waiting for the other device to enter this code…");
    } else if (msg.type === "joined" && role === "receiver") {
      notice(noticeId, "Code accepted. Connecting to sender…");
    } else if (msg.type === "peer-left") {
      notice(noticeId, "The other device disconnected.", true);
    }
  }
  function configureSenderChannel(dc) {
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = 1024 * 1024;
    dc.onopen = () => { notice("send-notice", "Connected! Sending files directly to the other device…"); sendFiles(); };
    dc.onerror = () => notice("send-notice", "Transfer channel error. Please retry.", true);
  }
  function waitForBuffer(dc) {
    if (dc.bufferedAmount < 4 * 1024 * 1024) return Promise.resolve();
    return new Promise(resolve => dc.addEventListener("bufferedamountlow", resolve, { once: true }));
  }
  async function sendFiles() {
    if (transferBusy || !channel || channel.readyState !== "open") return;
    transferBusy = true;
    const total = files.reduce((sum, file) => sum + file.size, 0);
    let overall = 0;
    try {
      for (const file of files) {
        channel.send(JSON.stringify({ type: "file-start", name: file.name, size: file.size, mime: file.type || "application/octet-stream" }));
        for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
          await waitForBuffer(channel);
          const buffer = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
          channel.send(buffer);
          overall += buffer.byteLength;
          setProgress("send", "Sending " + file.name, total ? overall / total * 100 : 100);
        }
        channel.send(JSON.stringify({ type: "file-end" }));
      }
      notice("send-notice", "Transfer sent. You can safely close this tab after the receiver saves the files.");
      setProgress("send", "Transfer complete", 100);
    } catch (e) {
      notice("send-notice", "Transfer stopped: " + e.message, true);
    } finally { transferBusy = false; }
  }
  function configureReceiverChannel(dc) {
    dc.binaryType = "arraybuffer";
    dc.onopen = () => notice("receive-notice", "Connected! Ready to receive files.");
    dc.onmessage = event => {
      if (typeof event.data === "string") {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg.type === "file-start") {
          receivedFile = { name: msg.name || "shared-file", size: msg.size || 0, mime: msg.mime || "application/octet-stream", chunks: [], received: 0 };
          setProgress("receive", "Receiving " + receivedFile.name, 0);
        } else if (msg.type === "file-end" && receivedFile) {
          const blob = new Blob(receivedFile.chunks, { type: receivedFile.mime });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url; a.download = receivedFile.name; a.className = "download-link";
          a.textContent = "↓ Save " + receivedFile.name;
          const box = document.getElementById("receive-session");
          box.appendChild(a);
          box.classList.remove("hidden");
          setProgress("receive", "Received " + receivedFile.name, 100);
          notice("receive-notice", "File received. Tap its save button to download it.");
          receivedFile = null;
          setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
        }
      } else if (receivedFile) {
        receivedFile.chunks.push(event.data);
        receivedFile.received += event.data.byteLength;
        setProgress("receive", "Receiving " + receivedFile.name, receivedFile.size ? receivedFile.received / receivedFile.size * 100 : 100);
      }
    };
    dc.onerror = () => notice("receive-notice", "Transfer channel error. Please retry.", true);
  }
  function closeSession() {
    if (socket) { try { socket.close(); } catch {} socket = null; }
    if (pc) { try { pc.close(); } catch {} pc = null; }
    channel = null; remoteCandidates = []; pendingSignals = []; transferBusy = false;
  }

  tabs.forEach(tab => tab.addEventListener("click", () => {
    const isSend = tab.dataset.mode === "send";
    tabs.forEach(item => {
      const active = item === tab;
      item.classList.toggle("active", active);
      item.setAttribute("aria-selected", String(active));
    });
    sendPanel.classList.toggle("hidden", !isSend);
    receivePanel.classList.toggle("hidden", isSend);
  }));
  fileInput.addEventListener("change", () => {
    files = [...fileInput.files];
    selected.innerHTML = "";
    files.forEach(file => {
      const item = document.createElement("div");
      item.className = "file-list-item";
      const size = file.size < 1048576 ? (file.size / 1024).toFixed(1) + " KB" : (file.size / 1048576).toFixed(1) + " MB";
      item.textContent = file.name + " · " + size;
      selected.appendChild(item);
    });
    sendButton.disabled = files.length === 0;
  });
  const dropzone = document.querySelector(".dropzone");
  ["dragenter", "dragover"].forEach(name => dropzone.addEventListener(name, event => { event.preventDefault(); dropzone.classList.add("file-drop-active"); }));
  ["dragleave", "drop"].forEach(name => dropzone.addEventListener(name, event => { event.preventDefault(); dropzone.classList.remove("file-drop-active"); }));
  dropzone.addEventListener("drop", event => {
    const incoming = [...event.dataTransfer.files];
    if (incoming.length) {
      const transfer = new DataTransfer();
      incoming.forEach(file => transfer.items.add(file));
      fileInput.files = transfer.files;
      fileInput.dispatchEvent(new Event("change"));
    }
  });
  codeInputs.forEach((input, index) => {
    input.addEventListener("input", () => {
      input.value = input.value.replace(/\D/g, "").slice(0, 1);
      if (input.value && codeInputs[index + 1]) codeInputs[index + 1].focus();
    });
    input.addEventListener("keydown", event => {
      if (event.key === "Backspace" && !input.value && codeInputs[index - 1]) codeInputs[index - 1].focus();
    });
    input.addEventListener("paste", event => {
      const digits = (event.clipboardData.getData("text") || "").replace(/\D/g, "").slice(0, 6);
      if (digits) {
        event.preventDefault();
        codeInputs.forEach((box, i) => box.value = digits[i] || "");
        codeInputs[Math.min(digits.length, 5)].focus();
      }
    });
  });
  sendButton.addEventListener("click", async () => {
    if (!files.length) return;
    closeSession(); diagnostics = []; lastStatus = {}; resetCandidateCounts(); role = "sender"; roomCode = makeCode();
    sendButton.disabled = true; sendButton.textContent = "Creating room…";
    try {
      await openSocket(role, roomCode);
      await createPeerConnection();
      showSession("send", '<div class="session-title">SHARE THIS CODE WITH YOUR OTHER DEVICE</div><div class="share-code">' + roomCode + '</div><div class="session-actions"><button class="mini-button" id="copy-code">Copy code</button><button class="mini-button" id="cancel-send">Cancel</button></div><div class="status-line">Waiting for receiver to connect…</div>');
      document.getElementById("copy-code").addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(roomCode); notice("send-notice", "Sharing code copied."); }
        catch { notice("send-notice", "Please copy the six-digit code manually."); }
      });
      document.getElementById("cancel-send").addEventListener("click", () => { closeSession(); document.getElementById("send-session").classList.add("hidden"); sendButton.disabled = false; sendButton.classList.remove("hidden"); sendButton.innerHTML = 'Create sharing code <span>→</span>'; });
      sendButton.classList.add("hidden");
    } catch (error) {
      notice("send-notice", error.message, true);
      sendButton.disabled = false; sendButton.innerHTML = 'Create sharing code <span>→</span>';
    }
  });
  receiveButton.addEventListener("click", async () => {
    const code = codeInputs.map(input => input.value).join("");
    if (!/^\d{6}$/.test(code)) { notice("receive-notice", "Please enter all six digits of the sharing code.", true); return; }
    closeSession(); diagnostics = []; lastStatus = {}; resetCandidateCounts(); role = "receiver"; roomCode = code;
    receiveButton.disabled = true; receiveButton.textContent = "Connecting…";
    try {
      await openSocket(role, roomCode);
      await createPeerConnection();
      showSession("receive", '<div class="session-title">PAIRING CODE ACCEPTED</div><div class="status-line">Waiting for the sender…</div>');
      receiveButton.classList.add("hidden");
    } catch (error) {
      notice("receive-notice", error.message, true);
      receiveButton.disabled = false; receiveButton.innerHTML = 'Connect <span>→</span>';
    }
  });
  window.addEventListener("beforeunload", closeSession);
})();
