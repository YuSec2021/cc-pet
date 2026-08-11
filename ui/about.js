window.__TAURI__?.app?.getVersion?.().then((version) => {
  document.getElementById("version").textContent = `版本 ${version}`;
}).catch(() => {});

document.getElementById("project-link")?.addEventListener("click", (event) => {
  event.preventDefault();
  window.__TAURI__?.core?.invoke?.("open_project_link");
});
