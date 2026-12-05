const allow = document.getElementById("allow");
const status = document.getElementById("status");
allow.onclick = async () => {
  allow.disabled = true;
  status.textContent = "正在请求麦克风权限…";
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    stream.getTracks().forEach(track => track.stop());
    status.textContent = "已授权。返回视频后，点击「开始练习」即可录音。";
  } catch (error) {
    status.textContent = error.name === "NotFoundError"
      ? "找不到麦克风，连接设备后可重试。"
      : "请在 Chrome 地址栏的网站设置中允许语伴使用麦克风，再重试。";
  } finally { allow.disabled = false; }
};
document.getElementById("done").onclick = () => window.close();
