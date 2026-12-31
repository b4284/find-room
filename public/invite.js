import qrcode from "./vendor/qrcode.js";

const $ = (id) => document.getElementById(id);
const QUIET = 4; // QR code 四周必須留白 4 格，才掃得到

function drawQr(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x + QUIET} ${y + QUIET}h1v1h-1z`;
  }
  $("qr").setAttribute("viewBox", `0 0 ${n + 2 * QUIET} ${n + 2 * QUIET}`);
  $("qr-path").setAttribute("d", d);
}

/** 「邀請」視窗：QR code、傳送連結、複製連結 */
export function setupInvite(code, roomKey, codeText) {
  // openExternalBrowser 讓 LINE 用手機的瀏覽器開啟，內建瀏覽器常拿不到定位
  // # 後面是金鑰，瀏覽器不會送給伺服器
  const url = `${location.origin}/r/${code}?openExternalBrowser=1#${roomKey}`;
  const dialog = $("invite");
  drawQr(url);
  if (["localhost", "127.0.0.1"].includes(location.hostname)) {
    $("invite-note").textContent = "這是 localhost 網址，只有這台電腦能開。請改用公開網址開啟網頁，再邀請別人。";
  }

  $("share").onclick = () => dialog.showModal();
  $("invite-close").onclick = () => dialog.close();
  // 點視窗外面也能關閉
  dialog.onclick = (e) => {
    if (e.target === dialog) dialog.close();
  };

  $("send").hidden = !navigator.share;
  $("send").onclick = () =>
    navigator.share({ title: "找到彼此", text: `加入房間 ${codeText}`, url }).catch(() => {});

  $("copy").onclick = async () => {
    let done = "已複製";
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      done = "無法複製，請用 QR code";
    }
    $("copy").textContent = done;
    setTimeout(() => ($("copy").textContent = "複製連結"), 2000);
  };
}
