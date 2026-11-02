// Loader for the bundled pdf.js viewer (pdfjs/web/viewer.html?src=<pdf url>).
// The popup's "Serve PDF" button opens it so content.js gets a DOM text layer
// to select from — the browser's built-in PDF viewer is a plugin that content
// scripts can't see into.
//
// We fetch the bytes ourselves and hand them to pdf.js as data, instead of
// using the viewer's own ?file= param: the generic viewer refuses cross-origin
// file URLs. file:// needs "Allow access to file URLs" on for the extension,
// plus file: in viewer.html's connect-src (vendor-pdfjs.sh adds it).

const zehntageSrc = new URLSearchParams(location.search).get("src");
// content.js reports this as the page URL instead of the chrome-extension:// one.
window.zehntagePageUrl = zehntageSrc || undefined;

// Don't let the viewer open its demo PDF while ours loads.
document.addEventListener("webviewerloaded", () => {
  window.PDFViewerApplicationOptions?.set("defaultUrl", "");
});

function loadBytes(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url);
    xhr.responseType = "arraybuffer";
    // file:// answers with status 0 on success.
    xhr.onload = () =>
      xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300)
        ? resolve(new Uint8Array(xhr.response))
        : reject(new Error(`HTTP ${xhr.status}`));
    xhr.onerror = () => reject(new Error("network error"));
    xhr.send();
  });
}

function filenameOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop()) || "document.pdf";
  } catch {
    return "document.pdf";
  }
}

async function openSrc() {
  const app = window.PDFViewerApplication;
  await app.initializedPromise;
  if (!zehntageSrc) return;
  const filename = filenameOf(zehntageSrc);
  document.title = filename;
  try {
    const data = await loadBytes(zehntageSrc);
    await app.open({ data, filename: /\.pdf$/i.test(filename) ? filename : filename + ".pdf" });
  } catch (err) {
    console.error("[ZehnTage] could not load", zehntageSrc, err);
    const hint = zehntageSrc.startsWith("file:")
      ? "Enable “Allow access to file URLs” for ZehnTage on the extensions page, or open the file here (Ctrl+O / drag & drop)."
      : "Open the file here instead (Ctrl+O / drag & drop).";
    const bar = document.createElement("div");
    bar.textContent = `ZehnTage could not load ${filename}: ${err.message}. ${hint}`;
    bar.style.cssText =
      "position:fixed;top:40px;left:0;right:0;z-index:100000;padding:10px 16px;" +
      "background:#b3261e;color:#fff;font:14px sans-serif";
    document.body.append(bar);
  }
}

// viewer.mjs is a module (deferred), so PDFViewerApplication exists only after
// parsing; DOMContentLoaded fires after deferred modules have run.
document.addEventListener("DOMContentLoaded", openSrc);
