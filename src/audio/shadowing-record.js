// The extension owns the input stream and stops its tracks on every exit path.
let microphoneOwner = null;
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "lm-shadow-mic" || !lmShadowSender(port.sender)) return;
  let stream, recorder, chunks, closed = false, busy = false, deadline;
  function release() {
    clearTimeout(deadline);
    if (recorder?.state === "recording") recorder.stop();
    recorder = null;
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    if (microphoneOwner === port) microphoneOwner = null;
  }
  function send(data) { if (!closed) port.postMessage(data); }
  port.onDisconnect.addListener(() => { closed = true; release(); });
  port.onMessage.addListener(async message => {
    if (closed || busy || !message) return;
    const { action } = message;
    busy = true;
    try {
      if (action === "check" || action === "arm") {
        const permission = await navigator.permissions.query({ name: "microphone" });
        if (closed) return;
        if (permission.state !== "granted") {
          send({ code: "permission", error: "录音需要先授权语伴使用麦克风" });
          return;
        }
        if (action === "check") { send({ ok: true }); return; }
        if (microphoneOwner && microphoneOwner !== port) throw new Error("语伴正在另一个标签页录音");
        release();
        microphoneOwner = port;
        const acquired = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
        if (closed) { acquired.getTracks().forEach(track => track.stop()); return; }
        stream = acquired;
        // An abandoned client can never leave the microphone running indefinitely.
        deadline = setTimeout(() => { release(); port.disconnect(); }, 58000);
        send({ ok: true });
      } else if (action === "start" && stream && !recorder) {
        const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "";
        recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32000 });
        chunks = [];
        recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        recorder.start();
        send({ ok: true });
      } else if (action === "stop" && recorder?.state === "recording") {
        const finished = recorder;
        const blob = await new Promise((resolve, reject) => {
          finished.onstop = () => resolve(new Blob(chunks, { type: finished.mimeType }));
          finished.onerror = () => reject(new Error("录音设备已中断"));
          finished.stop();
        });
        release();
        if (!blob.size || blob.size > 1024 * 1024) throw new Error("本轮没有可用的录音");
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        send({ audio: btoa(binary), mime: blob.type });
      } else {
        throw new Error("录音已结束，请重新开始");
      }
    } catch (error) {
      release();
      send({ error: error.name === "NotFoundError" ? "找不到麦克风。可关闭录音继续练习" : error.message });
    } finally { busy = false; }
  });
});
