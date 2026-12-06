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

function addCopyLinkButton() {
  const toolsMenu = document.getElementById("secondaryToolbarToggle");
  if (!zehntageSrc || !toolsMenu) return;

  const button = document.createElement("button");
  button.id = "zehntage-copy-pdf-link";
  button.type = "button";
  button.className = "toolbarButton";
  button.title = "Copy original PDF link";
  button.setAttribute("aria-label", button.title);
  button.innerHTML = `
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
         stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M10 13a4 4 0 0 0 6 .5l4-4a4 4 0 0 0-5.7-5.7L12 6"/>
      <path d="M14 11a4 4 0 0 0-6-.5l-4 4a4 4 0 0 0 5.7 5.7L12 18"/>
    </svg>`;

  const status = document.createElement("div");
  status.id = "zehntage-copy-pdf-status";
  status.setAttribute("role", "status");
  toolsMenu.before(button);
  toolsMenu.parentElement.append(status);

  let clearStatus;
  button.addEventListener("click", async () => {
    let message;
    try {
      await navigator.clipboard.writeText(zehntageSrc);
      message = "Original PDF link copied";
    } catch {
      message = "Could not copy the PDF link";
    }
    clearTimeout(clearStatus);
    status.textContent = message;
    clearStatus = setTimeout(() => { status.textContent = ""; }, 2500);
  });
}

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
document.addEventListener("DOMContentLoaded", addCopyLinkButton);
