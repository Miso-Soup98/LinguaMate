// The extension document owns the microphone. Only completed clips travel to the practice panel.
var lmShadowingMic = {
  async open(send) {
    const result = await send("LM_SHADOW_PREPARE");
    if (!result?.ok) throw new Error(result?.error || "无法启动录音");
    const port = chrome.runtime.connect({ name: "lm-shadow-mic" });
    let request, closed = false;
    function close(error = new Error("录音已停止")) {
      if (closed) return;
      closed = true;
      port.disconnect();
      request?.finish(error);
    }
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      close(new Error("录音连接已断开，请重试"));
    });
    port.onMessage.addListener(msg => {
      if (msg.error) request?.finish(Object.assign(new Error(msg.error), { code: msg.code }));
      else request?.finish(null, msg);
    });
    return {
      command(action) {
        if (closed || request) return Promise.reject(new Error("录音连接暂不可用"));
        return new Promise((resolve, reject) => {
          const timeout = setTimeout(() => close(new Error("麦克风响应超时，请重试")), 9000);
          request = { finish(error, value) {
            clearTimeout(timeout);
            request = null;
            if (error) reject(error); else resolve(value);
          } };
          try { port.postMessage({ action }); }
          catch (_) { close(new Error("无法连接到录音组件，请刷新视频后重试")); }
        });
      },
      close
    };
  }
};
