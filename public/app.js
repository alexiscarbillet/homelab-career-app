// Roadmap progress, stored on the server and shared by everyone who opens the page.
// Who you are comes from your lab client certificate (/api/me): admins (and WRITERS) tick items,
// members see the same page read-only.
const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]'));
const progressFill = document.getElementById("progressFill");
const progressText = document.getElementById("progressText");
const header = document.querySelector(".progress-header");

// Item key: its text plus an occurrence number for repeated text, exactly as the old
// localStorage version computed it, so old progress can be imported.
const seen = {};
const keys = checkboxes.map((checkbox) => {
  const text = (checkbox.closest("label")?.textContent || "").replace(/\s+/g, " ").trim();
  seen[text] = (seen[text] || 0) + 1;
  return `${text}#${seen[text]}`;
});

const status = document.createElement("span");
status.className = "identity-status";
header.insertBefore(status, header.lastElementChild);

const banner = document.createElement("div");
banner.className = "app-banner";
banner.hidden = true;
document.querySelector(".progress-wrapper").append(banner);

function showBanner(message) {
  banner.textContent = message;
  banner.hidden = !message;
}

function updateProgress() {
  const total = checkboxes.length;
  const checked = checkboxes.filter((checkbox) => checkbox.checked).length;
  const percentage = total ? Math.round((checked / total) * 100) : 0;
  progressFill.style.width = `${percentage}%`;
  progressText.textContent = `${percentage}% Completed (${checked}/${total})`;
}

function applyProgress(checked) {
  checkboxes.forEach((checkbox, index) => {
    const entry = checked[keys[index]];
    checkbox.checked = Boolean(entry);
    checkbox.title = entry ? `Ticked by ${entry.by} on ${entry.at.slice(0, 10)}` : "";
  });
  updateProgress();
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: options.body ? { "Content-Type": "application/json" } : {}
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error || `Request failed (${response.status}).`);
  }
  return body;
}

async function refresh() {
  const { checked } = await api("/api/progress");
  applyProgress(checked);
}

function addImportPanel() {
  const panel = document.createElement("details");
  panel.className = "import-panel";
  panel.innerHTML = `
    <summary>Import progress from the old page</summary>
    <p>On the old roadmap page, in the same browser, open the developer console (F12) and run
      <code>copy(localStorage.getItem('homelab-career-progress-v1'))</code>, then paste here.
      Importing only adds ticks.</p>
    <textarea rows="4" spellcheck="false" aria-label="Old progress JSON"></textarea>
    <button type="button">Import</button>
    <span class="import-result" role="status"></span>`;
  const textarea = panel.querySelector("textarea");
  const result = panel.querySelector(".import-result");
  panel.querySelector("button").addEventListener("click", async () => {
    try {
      const state = JSON.parse(textarea.value || "{}");
      const body = await api("/api/progress/import", { method: "POST", body: JSON.stringify({ state }) });
      applyProgress(body.checked);
      result.textContent = `${body.added} item(s) added.`;
      textarea.value = "";
    } catch (error) {
      result.textContent = error instanceof SyntaxError ? "That is not valid JSON." : error.message;
    }
  });
  document.querySelector(".container").append(panel);
}

async function start() {
  checkboxes.forEach((checkbox) => { checkbox.disabled = true; });
  updateProgress();
  let me;
  try {
    me = await api("/api/me");
    await refresh();
  } catch (error) {
    showBanner(error.message);
    return;
  }
  status.textContent = `${me.user} · ${me.canWrite ? "can edit" : "read-only"}`;
  if (!me.canWrite) {
    document.body.classList.add("read-only");
    return;
  }
  checkboxes.forEach((checkbox, index) => {
    checkbox.disabled = false;
    checkbox.addEventListener("change", async () => {
      updateProgress();
      try {
        const { checked } = await api("/api/progress", {
          method: "PUT",
          body: JSON.stringify({ key: keys[index], checked: checkbox.checked })
        });
        applyProgress(checked);
        showBanner("");
      } catch (error) {
        checkbox.checked = !checkbox.checked;
        updateProgress();
        showBanner(`Not saved: ${error.message}`);
      }
    });
  });
  addImportPanel();
}

// Pick up ticks made on another device when the tab comes back.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !banner.textContent.startsWith("Open this page")) {
    refresh().catch((error) => showBanner(error.message));
  }
});

start();
