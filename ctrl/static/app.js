(() => {
  "use strict";

  const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
  const ALLOWED_EXTS = [".zip", ".tar.gz", ".tgz", ".tar"];
  const STEP_KEYS = [
    "ingest",
    "unpack",
    "pinecone_lookup",
    "agent_verify",
    "policy_and_proof",
    "checkpoint_reset",
  ];

  const state = {
    route: window.location.pathname === "/desk" ? "desk" : "landing",
    deskMode: "builtin",
    runs: [],
    status: null,
    activeRun: null,
    activeRunIsLive: false,
    selectedRunId: null,
    selectedScenario: "silent_rot",
    activeTab: "diff",
    activeWalk: 0,
    contrastShowHealthy: false,
    pendingFile: null,
    pinnedBaseline: null,
    running: false,
    eventSource: null,
    uploadAbort: null,
  };

  const $ = (id) => document.getElementById(id);

  function esc(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    return String(iso).slice(0, 19).replace("T", " ");
  }

  function fmtBytes(n) {
    const num = Number(n || 0);
    if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} MiB`;
    if (num >= 1024) return `${(num / 1024).toFixed(1)} KiB`;
    return `${num} B`;
  }

  function shortId(id) {
    if (!id) return "—";
    const s = String(id);
    return s.length > 20 ? `${s.slice(0, 11)}…${s.slice(-6)}` : s;
  }

  function isValidArchiveName(name) {
    const lower = String(name || "").toLowerCase();
    return ALLOWED_EXTS.some((ext) => lower.endsWith(ext));
  }

  function setBanner(id, msg) {
    const el = $(id);
    if (!el) return;
    if (!msg) {
      el.classList.add("hidden");
      return;
    }
    if (id === "queue-banner") {
      $("queue-banner-text").textContent = msg;
    } else {
      el.textContent = msg;
    }
    el.classList.remove("hidden");
  }

  function navigate(route, opts = {}) {
    const target = route === "desk" ? "desk" : "landing";
    state.route = target;
    $("view-landing").classList.toggle("hidden", target !== "landing");
    $("view-desk").classList.toggle("hidden", target !== "desk");
    for (const a of document.querySelectorAll(".nav-link[data-route]")) {
      a.classList.toggle("active", a.dataset.route === target);
    }
    if (opts.mode) setDeskMode(opts.mode);
    const nextPath = target === "desk" ? "/desk" : "/";
    if (window.location.pathname !== nextPath && !opts.fromPop) {
      window.history.pushState({ route: target }, "", nextPath);
    }
    if (opts.scrollTo) {
      requestAnimationFrame(() => {
        const el = $(opts.scrollTo);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    } else if (!opts.keepScroll) {
      window.scrollTo({ top: 0, behavior: "auto" });
    }
  }

  function setDeskMode(mode) {
    state.deskMode = mode === "upload" ? "upload" : "builtin";
    for (const btn of document.querySelectorAll(".mode-btn")) {
      const on = btn.dataset.mode === state.deskMode;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    }
    $("panel-builtin").classList.toggle("hidden", state.deskMode !== "builtin");
    $("panel-upload").classList.toggle("hidden", state.deskMode !== "upload");
  }

  function renderTelemetry(data) {
    state.status = data;
    const d = data.drill || {};
    const names = (data.connectors || []).map((c) => c.provider).join(" · ") || "none";
    const ok = data.ctrl_env_secrets === 0 && Boolean(d.ok);

    $("telemetry-dot").className = `dot ${ok ? "ok" : "bad"}`;
    $("footer-status").textContent = d.ok
      ? `2 Sprites · deny * · ${d.env_secret_count} keys`
      : "drill: unreachable";

    const probeText = data.box_append_only_http
      ? `Box DELETE HTTP ${data.box_append_only_http}`
      : "Box DELETE unprobed";
    $("desk-telemetry-line").textContent = d.ok
      ? `ctrl: ${data.ctrl_env_secrets} env keys · drill: deny *, ${d.env_secret_count} keys, cp ${d.checkpoint_id || "—"}, boot ${d.boot_id || "?"} · ${probeText}`
      : `ctrl: ${data.ctrl_env_secrets} env keys · drill: unreachable`;

    $("pop-ctrl-keys").textContent = String(data.ctrl_env_secrets ?? "—");
    $("pop-connectors").textContent = names;
    $("pop-egress").textContent = d.egress_policy || "deny *";
    $("pop-drill-keys").textContent = d.ok ? String(d.env_secret_count ?? 0) : "—";
    $("pop-drill-boot").textContent = d.ok ? `${d.boot_id || "?"} / ${d.checkpoint_id || "—"}` : "unreachable";
    $("pop-box-probe").textContent = data.box_append_only_http
      ? `HTTP ${data.box_append_only_http} (${data.box_append_only_enforced ? "blocked" : "allowed"})`
      : "unprobed";

    if (data.box_append_only_http) {
      $("ledger-subtitle").innerHTML = `Real runs audited from <code>Backstop/Inbox</code> with append-only proof certificates in <code>Backstop/Proofs</code> (DELETE probed HTTP <code>${esc(data.box_append_only_http)}</code>).`;
    }
  }

  function renderLandingHeroCard() {
    const rotRun =
      state.runs.find((r) => r.verdict === "SILENT_ROT") ||
      state.runs[0];
    if (!rotRun) return;

    $("hero-card-archive").textContent = rotRun.archive_name || "—";
    const verdictEl = $("hero-card-verdict");
    verdictEl.textContent = rotRun.verdict || "—";
    verdictEl.className = `verdict-chip chip-${rotRun.verdict || "neutral"}`;
    $("hero-tar-name").textContent = rotRun.archive_name || "archive";

    const sqlOk = (rotRun.sqlite_reports || []).every((s) => s.ok);
    $("hero-sqlite-status").textContent = sqlOk
      ? "→ ok (no corruption reported)"
      : "→ sqlite integrity error";

    const diff = rotRun.structural_diff || {};
    const rows = [];
    for (const [tbl, td] of Object.entries(diff.table_diffs || {})) {
      if (td.status === "DROP" || td.status === "MISSING") {
        rows.push(
          `<div class="hdiff-row drop"><span class="hdiff-k">${esc(tbl.split(":").pop())}</span><span class="hdiff-v">${esc(td.baseline)} → ${esc(td.current)} (${Number(td.pct_change).toFixed(1)}%)</span></div>`
        );
      }
    }
    for (const folder of diff.missing_folders || []) {
      rows.push(
        `<div class="hdiff-row drop"><span class="hdiff-k">${esc(folder)}/</span><span class="hdiff-v">MISSING</span></div>`
      );
    }
    if (diff.file_count_baseline !== null && diff.file_count_baseline !== undefined) {
      const fPct = Number(diff.file_count_pct_change || 0);
      rows.push(
        `<div class="hdiff-row ${fPct <= -20 ? "drop" : ""}"><span class="hdiff-k">total_files</span><span class="hdiff-v ${fPct <= -20 ? "" : "ok"}">${esc(diff.file_count_baseline)} → ${esc(diff.file_count_current)} (${fPct.toFixed(1)}%)</span></div>`
      );
    }
    $("hero-diff-list").innerHTML = rows.length
      ? rows.join("")
      : `<div class="muted">No structural regressions recorded.</div>`;

    const rst = rotRun.drill_reset || {};
    const iso = rotRun.drill_isolation || {};
    $("hero-card-meta").textContent = `drill: ${iso.env_secret_count ?? 0} env keys · cp ${rst.checkpoint_id || "—"} · reboot ${rst.restore_wait_ms || 0} ms`;
  }

  function renderWalkthrough() {
    const idx = state.activeWalk;
    for (const btn of document.querySelectorAll(".walk-item")) {
      const on = Number(btn.dataset.walk) === idx;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    }

    const st = state.status || {};
    const d = st.drill || {};
    const rotRun = state.runs.find((r) => r.verdict === "SILENT_ROT") || state.runs[0] || {};
    const museRun = state.runs.find((r) => r.agent_source === "meta_muse") || rotRun;
    const rst = rotRun.drill_reset || {};
    const stage = $("walk-stage");

    if (idx === 0) {
      stage.innerHTML = `
        <div class="win-chrome">
          <div class="win-dots" aria-hidden="true"><span></span><span></span><span></span></div>
          <div class="win-tabs"><span class="win-tab mono">structural_diff · ${esc(rotRun.archive_name || "backup")}</span></div>
          <span class="verdict-chip chip-${esc(rotRun.verdict || "neutral")}">${esc(rotRun.verdict || "—")}</span>
        </div>
        <div class="win-content">
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Artifact</th><th class="num">Baseline</th><th class="num">Restored</th><th class="num">Delta</th><th>Status</th></tr></thead>
              <tbody>${buildDiffRows(rotRun.structural_diff, rotRun.snapshot)}</tbody>
            </table>
          </div>
          <p class="win-note">Pinecone baseline record: <code>${esc(shortId(rotRun.pinecone_baseline_id))}</code> · Meta Muse check: <code>${esc(museRun.agent_model || "muse-ember-1.1")}</code> (${esc(museRun.agent_latency_ms || 0)} ms)</p>
        </div>
      `;
    } else if (idx === 1) {
      const names = (st.connectors || []).map((c) => c.provider).join(", ") || "box, pinecone, meta";
      stage.innerHTML = `
        <div class="win-chrome">
          <div class="win-dots" aria-hidden="true"><span></span><span></span><span></span></div>
          <div class="win-tabs"><span class="win-tab mono">isolation_boundary.map</span></div>
          <span class="status-chip status-OK">ENFORCED</span>
        </div>
        <div class="win-content">
          <div class="arch-diagram">
            <div class="arch-box">
              <div class="arch-box-name mono">backstop-ctrl</div>
              <div class="arch-kv"><span>Role</span><span class="mono">web + policy</span></div>
              <div class="arch-kv"><span>Connectors</span><span class="mono">${esc(names)}</span></div>
              <div class="arch-kv"><span>Env secrets</span><span class="mono">${esc(st.ctrl_env_secrets ?? 0)}</span></div>
            </div>
            <div class="arch-arrow mono">──▶<br>keyed<br>RPC</div>
            <div class="arch-box drill-box">
              <div class="arch-box-name mono">backstop-drill</div>
              <div class="arch-kv"><span>Egress</span><span class="mono warn-text">${esc(d.egress_policy || "deny *")}</span></div>
              <div class="arch-kv"><span>Connectors</span><span class="mono">0</span></div>
              <div class="arch-kv"><span>Env secrets</span><span class="mono pass-text">${esc(d.ok ? d.env_secret_count : 0)}</span></div>
            </div>
          </div>
          <p class="win-note">Every untrusted tar/zip unpack and <code>python3 -I</code> script runs solely on <code>backstop-drill</code> with decoy canary credential files.</p>
        </div>
      `;
    } else if (idx === 2) {
      stage.innerHTML = `
        <div class="win-chrome">
          <div class="win-dots" aria-hidden="true"><span></span><span></span><span></span></div>
          <div class="win-tabs"><span class="win-tab mono">box_append_only.json</span></div>
          <span class="status-chip status-OK">IMMUTABLE</span>
        </div>
        <div class="win-content">
          <div class="kv-grid-2">
            <div class="kv-tile"><span class="k mono">DELETE PROBE</span><span class="v mono">${st.box_append_only_http ? `HTTP ${esc(st.box_append_only_http)} (denied)` : "pending"}</span></div>
            <div class="kv-tile"><span class="k mono">PROOFS UPLOADED</span><span class="v mono">${esc((st.counts || {}).box_proofs_uploaded ?? "—")} files (.json + .md)</span></div>
            <div class="kv-tile"><span class="k mono">SOURCE FILE ID</span><span class="v mono">${esc(rotRun.box_source_file_id || "—")}</span></div>
            <div class="kv-tile"><span class="k mono">PROOF JSON ID</span><span class="v mono">${esc(rotRun.box_proof_json_id || "—")}</span></div>
          </div>
          <p class="win-note">Backstop records live runs in <code>data/backstop.db</code> (${esc((st.counts || {}).total_runs ?? 0)} runs) and writes immutable receipts to <code>Backstop/Proofs</code> without touching source files.</p>
        </div>
      `;
    } else {
      const snippet = String(museRun.agent_script || "# Verification script generated per archive").split("\n").slice(0, 7).join("\n");
      stage.innerHTML = `
        <div class="win-chrome">
          <div class="win-dots" aria-hidden="true"><span></span><span></span><span></span></div>
          <div class="win-tabs"><span class="win-tab mono">checkpoint_reset.log</span></div>
          <span class="status-chip status-OK">${rst.saw_reboot ? "REBOOTED" : "READY"}</span>
        </div>
        <div class="win-content">
          <div class="kv-grid-2">
            <div class="kv-tile"><span class="k mono">CHECKPOINT</span><span class="v mono">${esc(rst.checkpoint_id || d.checkpoint_id || "—")}</span></div>
            <div class="kv-tile"><span class="k mono">RESTORE WAIT</span><span class="v mono pass-text">${rst.restore_wait_ms ? `${esc(rst.restore_wait_ms)} ms` : "—"}</span></div>
            <div class="kv-tile"><span class="k mono">BOOT ID BEFORE</span><span class="v mono">${esc(rst.boot_id_before || "—")}</span></div>
            <div class="kv-tile"><span class="k mono">BOOT ID AFTER</span><span class="v mono">${esc(rst.boot_id_after || "—")}</span></div>
          </div>
          <pre class="code-box" style="margin:0;">${esc(snippet)}</pre>
        </div>
      `;
    }
  }

  function renderLandingSchemaWindow() {
    const healthy = state.runs.find((r) => r.verdict === "VERIFIED") || state.runs[0];
    const el = $("landing-schema-window");
    if (!el) return;
    if (!healthy) {
      el.innerHTML = `
        <div class="win-chrome">
          <div class="win-dots" aria-hidden="true"><span></span><span></span><span></span></div>
          <div class="win-tabs"><span class="win-tab mono">proof_certificate.json</span></div>
        </div>
        <div class="win-content"><span class="muted">Loading recorded archive structure…</span></div>
      `;
      return;
    }

    const snap = healthy.snapshot || {};
    const tables = Object.entries(snap.tables || {});
    const lines = [
      `<span class="sc-dim">{</span>`,
      `  <span class="sc-key">"archive_name"</span>: <span class="sc-val">"${esc(healthy.archive_name)}"</span>,`,
      `  <span class="sc-key">"verdict"</span>: <span class="sc-ok">"${esc(healthy.verdict)}"</span>,`,
      `  <span class="sc-key">"file_count"</span>: <span class="sc-val">${esc(snap.file_count ?? 0)}</span>,`,
      `  <span class="sc-key">"folders"</span>: <span class="sc-val">${esc(JSON.stringify(snap.folders || []))}</span>,`,
      `  <span class="sc-key">"sqlite_ok"</span>: <span class="sc-ok">${snap.sqlite_ok !== false ? "true" : "false"}</span>,`,
      `  <span class="sc-key">"tables"</span>: <span class="sc-dim">{</span>`,
      ...tables.slice(0, 6).map(([k, v], i) => {
        const comma = i < Math.min(tables.length, 6) - 1 ? "," : "";
        return `    <span class="sc-key">"${esc(k)}"</span>: <span class="sc-val">${esc(v)}</span>${comma}`;
      }),
      `  <span class="sc-dim">},</span>`,
      `  <span class="sc-key">"sha256"</span>: <span class="sc-val">"${esc((healthy.archive_sha256 || "").slice(0, 24))}…"</span>,`,
      `  <span class="sc-key">"box_proof_json_id"</span>: <span class="sc-val">"${esc(healthy.box_proof_json_id || "local-proof")}"</span>`,
      `<span class="sc-dim">}</span>`,
    ];

    el.innerHTML = `
      <div class="win-chrome">
        <div class="win-dots" aria-hidden="true"><span></span><span></span><span></span></div>
        <div class="win-tabs"><span class="win-tab mono">snapshot · ${esc(healthy.backup_series || "archive")}.proof.json</span></div>
        <span class="status-chip status-OK">VERIFIED</span>
      </div>
      <div class="win-content">
        <ol class="schema-lines mono">
          ${lines.map((html, i) => `<li><span class="ln">${i + 1}</span><span>${html}</span></li>`).join("")}
        </ol>
      </div>
    `;
  }

  function buildDiffRows(diff, snapshot) {
    const rows = [];
    if (diff && diff.has_baseline) {
      for (const [tbl, td] of Object.entries(diff.table_diffs || {})) {
        const cls = td.status === "DROP" || td.status === "MISSING" ? "diff-row-drop" : "";
        const deltaStr = `${td.delta >= 0 ? "+" : ""}${td.delta} (${td.pct_change >= 0 ? "+" : ""}${Number(td.pct_change).toFixed(1)}%)`;
        rows.push(
          `<tr class="${cls}">
            <td class="mono">${esc(tbl)}</td>
            <td class="num mono">${esc(td.baseline)}</td>
            <td class="num mono">${esc(td.current)}</td>
            <td class="num mono">${esc(deltaStr)}</td>
            <td><span class="status-chip status-${esc(td.status)}">${esc(td.status)}</span></td>
          </tr>`
        );
      }
      for (const folder of diff.missing_folders || []) {
        rows.push(
          `<tr class="diff-row-drop">
            <td class="mono">${esc(folder)}/</td>
            <td class="num mono">present</td>
            <td class="num mono">0 files</td>
            <td class="num mono">-100.0%</td>
            <td><span class="status-chip status-MISSING">MISSING</span></td>
          </tr>`
        );
      }
      if (diff.file_count_baseline !== null && diff.file_count_baseline !== undefined) {
        const fDelta = (diff.file_count_current ?? 0) - diff.file_count_baseline;
        const fPct = Number(diff.file_count_pct_change ?? 0);
        const fStatus = fPct <= -20 ? "DROP" : "OK";
        rows.push(
          `<tr class="${fStatus === "DROP" ? "diff-row-drop" : ""}">
            <td class="mono">total_files</td>
            <td class="num mono">${esc(diff.file_count_baseline)}</td>
            <td class="num mono">${esc(diff.file_count_current)}</td>
            <td class="num mono">${fDelta >= 0 ? "+" : ""}${fDelta} (${fPct >= 0 ? "+" : ""}${fPct.toFixed(1)}%)</td>
            <td><span class="status-chip status-${fStatus}">${fStatus}</span></td>
          </tr>`
        );
      }
      return rows.join("");
    }

    for (const [tbl, cnt] of Object.entries((snapshot && snapshot.tables) || {})) {
      rows.push(
        `<tr>
          <td class="mono">${esc(tbl)}</td>
          <td class="num mono">—</td>
          <td class="num mono">${esc(cnt)}</td>
          <td class="num mono">baseline</td>
          <td><span class="status-chip status-OK">RECORDED</span></td>
        </tr>`
      );
    }
    if (!rows.length) {
      const files = (snapshot && snapshot.file_count) ?? 0;
      rows.push(
        `<tr>
          <td class="mono">total_files</td>
          <td class="num mono">—</td>
          <td class="num mono">${esc(files)}</td>
          <td class="num mono">${files ? "no prior baseline" : "aborted"}</td>
          <td><span class="status-chip status-${files ? "OK" : "MISSING"}">${files ? "INFO" : "BLOCKED"}</span></td>
        </tr>`
      );
    }
    return rows.join("");
  }

  function resetPipelineForLive(label) {
    $("stage-archive-label").textContent = label || "—";
    $("stage-total-ms").textContent = "";
    for (const key of STEP_KEYS) {
      const node = document.querySelector(`.pipe-node[data-step="${key}"]`);
      if (!node) continue;
      node.dataset.state = key === "ingest" ? "running" : "idle";
      node.querySelector(".pipe-state").textContent = key === "ingest" ? "running" : "queued";
      node.querySelector(".pipe-ms").textContent = "";
    }
    $("pipeline-detail").textContent = `Streaming live events from backstop-ctrl → backstop-drill for ${label}…`;
    $("verdict-banner").className = "verdict-bar verdict-neutral";
    const vw = $("verdict-word");
    vw.textContent = "RUNNING";
    vw.className = "verdict-chip chip-RUNNING";
    $("insp-title").textContent = label || "Running…";
    $("insp-sha").textContent = "awaiting SHA-256 digest…";
    $("naive-tar-status").textContent = "—";
    $("naive-tar-status").className = "";
    $("pin-baseline-btn").classList.add("hidden");
  }

  function applyStepEvent(evt) {
    const node = document.querySelector(`.pipe-node[data-step="${evt.step}"]`);
    if (node) {
      node.dataset.state = evt.status || "ok";
      node.querySelector(".pipe-state").textContent = evt.status || "ok";
      node.querySelector(".pipe-ms").textContent = evt.elapsed_ms ? `${evt.elapsed_ms} ms` : "";
    }
    $("pipeline-detail").textContent = `[${evt.step}] ${evt.detail || ""}`;
    const idx = STEP_KEYS.indexOf(evt.step);
    if (idx >= 0 && idx + 1 < STEP_KEYS.length) {
      const nextNode = document.querySelector(`.pipe-node[data-step="${STEP_KEYS[idx + 1]}"]`);
      if (nextNode && nextNode.dataset.state === "idle") {
        nextNode.dataset.state = "running";
        nextNode.querySelector(".pipe-state").textContent = "running";
      }
    }
  }

  function renderActiveRun(run, isLive) {
    state.activeRun = run;
    state.activeRunIsLive = isLive;

    const badge = $("stage-source-badge");
    if (run.mode === "upload") {
      badge.textContent = "Live Upload Drill";
      badge.className = "source-badge live";
    } else if (isLive) {
      badge.textContent = "Live Fire Drill";
      badge.className = "source-badge live";
    } else {
      badge.textContent = "Recorded Box Run";
      badge.className = "source-badge";
    }

    $("stage-archive-label").textContent = run.archive_name || "—";
    let totalMs = 0;
    const stepsMap = {};
    for (const s of run.steps || []) {
      stepsMap[s.step] = s;
      totalMs += Number(s.elapsed_ms || 0);
    }
    $("stage-total-ms").textContent = totalMs ? `total ${totalMs} ms` : "";

    for (const key of STEP_KEYS) {
      const node = document.querySelector(`.pipe-node[data-step="${key}"]`);
      if (!node) continue;
      const evt = stepsMap[key];
      node.dataset.state = evt ? (evt.status || "ok") : "idle";
      node.querySelector(".pipe-state").textContent = evt ? (evt.status || "ok") : "—";
      node.querySelector(".pipe-ms").textContent = evt && evt.elapsed_ms ? `${evt.elapsed_ms} ms` : "";
    }

    const lastStep = (run.steps || [])[run.steps.length - 1];
    $("pipeline-detail").textContent = lastStep
      ? `[${lastStep.step}] ${lastStep.detail || ""}`
      : "Completed run loaded.";

    const v = run.verdict || "—";
    $("verdict-banner").className = `verdict-bar verdict-${v}`;
    const vw = $("verdict-word");
    vw.textContent = v;
    vw.className = `verdict-chip chip-${v}`;
    $("insp-title").textContent = run.archive_name || "—";
    $("insp-sha").textContent = `sha256: ${(run.archive_sha256 || "").slice(0, 24) || "—"} · ${fmtBytes(run.archive_bytes)}`;

    const tarEl = $("naive-tar-status");
    if (v === "SILENT_ROT") {
      tarEl.textContent = "exit 0 (MISSED)";
      tarEl.className = "fail-text";
    } else if (v === "VERIFIED") {
      tarEl.textContent = "exit 0 (OK)";
      tarEl.className = "pass-text";
    } else if (v === "CORRUPT") {
      tarEl.textContent = "CRC / decode error";
      tarEl.className = "fail-text";
    } else if (v === "QUARANTINED") {
      const hasZipSlip = (run.security_alarms || []).some((a) => a.code === "ZIP_SLIP");
      tarEl.textContent = hasZipSlip ? "traversal risk" : "canary tripped";
      tarEl.className = "fail-text";
    } else {
      tarEl.textContent = "—";
      tarEl.className = "";
    }

    const canPin = run.mode === "upload" && v === "VERIFIED" && run.snapshot && Object.keys(run.snapshot).length > 0;
    $("pin-baseline-btn").classList.toggle("hidden", !canPin);

    renderInspectorTab();
  }

  function renderInspectorTab() {
    const run = state.activeRun;
    const panel = $("tab-content");
    for (const btn of document.querySelectorAll(".tab-btn")) {
      const on = btn.dataset.tab === state.activeTab;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    }
    if (!run) {
      panel.innerHTML = `<div class="muted">No run selected yet.</div>`;
      return;
    }

    const rst = run.drill_reset || {};
    const iso = run.drill_isolation || {};
    const isoFooter = `
      <div class="iso-foot mono">
        <span>egress: <strong>${esc(iso.egress_policy || "deny *")}</strong></span>
        <span>drill keys: <strong>${esc(iso.env_secret_count ?? 0)}</strong></span>
        <span>checkpoint: <strong>${esc(rst.checkpoint_id || "—")}</strong></span>
        <span>reboot: <strong>${rst.boot_id_before && rst.boot_id_after ? `${esc(rst.boot_id_before)} → ${esc(rst.boot_id_after)} (${esc(rst.restore_wait_ms || 0)} ms)` : esc(rst.mode || "—")}</strong></span>
      </div>
    `;

    if (state.activeTab === "diff") {
      const bSrc = run.baseline_source || "none";
      const bLabel =
        bSrc === "pinecone"
          ? shortId(run.pinecone_baseline_id)
          : bSrc === "session_baseline"
          ? "pinned session v1"
          : bSrc === "local_db_fallback"
          ? "local-db fallback"
          : "none (first version)";
      panel.innerHTML = `
        <div class="meta-grid">
          <div class="meta-item"><span class="k">Run Mode</span><span class="v">${esc(run.mode || "—")}</span></div>
          <div class="meta-item"><span class="k">Backup Series</span><span class="v">${esc(run.backup_series || "—")}</span></div>
          <div class="meta-item"><span class="k">Baseline Source</span><span class="v">${esc(bLabel)}</span></div>
          <div class="meta-item"><span class="k">Baseline Updated</span><span class="v">${run.baseline_updated ? "true (Pinecone)" : "false"}</span></div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Artifact</th><th class="num">Baseline</th><th class="num">Restored</th><th class="num">Delta</th><th>Status</th></tr></thead>
            <tbody>${buildDiffRows(run.structural_diff, run.snapshot)}</tbody>
          </table>
        </div>
        <ul class="reasons-list">${(run.reasons || []).map((r) => `<li>${esc(r)}</li>`).join("") || "<li>No issues recorded.</li>"}</ul>
        ${isoFooter}
      `;
    } else if (state.activeTab === "files") {
      const files = run.unpacked_files || [];
      const alarms = run.security_alarms || [];
      const sqlReports = run.sqlite_reports || [];

      let filesHtml = "";
      if (files.length) {
        filesHtml = `<table class="data-table"><thead><tr><th>Path</th><th class="num">Bytes</th><th>SHA-256</th></tr></thead><tbody>${files
          .map(
            (f) => `<tr>
              <td class="mono">${esc(f.path)}</td>
              <td class="num mono">${esc(fmtBytes(f.bytes))}</td>
              <td class="mono muted">${esc((f.sha256 || "").slice(0, 12) || "—")}</td>
            </tr>`
          )
          .join("")}</tbody></table>`;
      } else if (alarms.length) {
        filesHtml = `<div class="muted">Extraction aborted before writing any files to disk:</div><ul class="reasons-list">${alarms
          .map((a) => `<li class="fail-text mono">${esc(a.code)}: ${esc(a.detail)}</li>`)
          .join("")}</ul>`;
      } else {
        filesHtml = `<div class="muted">No extracted file list attached to this record. (Live drills and uploads include full extracted manifests; older Box records store aggregate counts: ${esc((run.snapshot || {}).file_count ?? 0)} files.)</div>`;
      }

      let sqlHtml = "";
      if (sqlReports.length) {
        sqlHtml = sqlReports
          .map((sr) => {
            const tblRows = Object.entries(sr.tables || {})
              .map(
                ([tname, info]) => `<tr>
                  <td class="mono">${esc(tname)}</td>
                  <td class="num mono">${esc(info.row_count ?? info)}</td>
                  <td class="mono muted">${esc((info.columns || []).join(", ") || "—")}</td>
                </tr>`
              )
              .join("");
            return `<div style="margin-bottom:12px;">
              <div class="mono" style="font-size:11.5px;margin-bottom:6px;">
                <strong>${esc(sr.path)}</strong> ·
                <span class="${sr.ok ? "pass-text" : "fail-text"}">PRAGMA integrity_check: ${esc(sr.integrity_check || sr.error || "failed")}</span>
              </div>
              ${
                tblRows
                  ? `<table class="data-table"><thead><tr><th>Table</th><th class="num">Rows</th><th>Columns</th></tr></thead><tbody>${tblRows}</tbody></table>`
                  : `<div class="muted mono" style="font-size:11px;">${esc(sr.error || "No user tables found.")}</div>`
              }
            </div>`;
          })
          .join("");
      } else {
        sqlHtml = `<div class="muted">No SQLite databases detected inside this archive.</div>`;
      }

      panel.innerHTML = `
        <div class="split-panes">
          <div class="sub-pane">
            <div class="sub-pane-head mono"><span>UNPACKED FILES</span><span>${esc(files.length || (run.snapshot || {}).file_count || 0)}</span></div>
            <div class="sub-pane-body">${filesHtml}</div>
          </div>
          <div class="sub-pane">
            <div class="sub-pane-head mono"><span>SQLITE INSPECTION (READ-ONLY)</span><span>${esc(sqlReports.length)} DB</span></div>
            <div class="sub-pane-body">${sqlHtml}</div>
          </div>
        </div>
        ${isoFooter}
      `;
    } else if (state.activeTab === "agent") {
      const usage = run.agent_usage || {};
      const reasoning = (usage.completion_tokens_details || {}).reasoning_tokens ?? "—";
      panel.innerHTML = `
        <div class="meta-grid">
          <div class="meta-item"><span class="k">Source</span><span class="v">${esc(run.agent_source || "—")}</span></div>
          <div class="meta-item"><span class="k">Model</span><span class="v">${esc(run.agent_model || "deterministic")}</span></div>
          <div class="meta-item"><span class="k">Latency</span><span class="v">${esc(run.agent_latency_ms || 0)} ms</span></div>
          <div class="meta-item"><span class="k">Tokens (total / reasoning)</span><span class="v">${esc(usage.total_tokens ?? "—")} / ${esc(reasoning)}</span></div>
        </div>
        <span class="win-label mono">VERIFICATION SCRIPT (EXECUTED WITH python3 -I)</span>
        <pre class="code-box">${esc(run.agent_script || "# Script skipped because archive was blocked or corrupt before execution.")}</pre>
        <span class="win-label mono" style="margin-top:14px;">EXECUTION STDOUT (EXIT ${esc(run.agent_exit_code ?? "—")})</span>
        <pre class="code-box">${esc(run.agent_stdout || run.agent_stderr || "(no output)")}</pre>
        ${isoFooter}
      `;
    } else if (state.activeTab === "proof") {
      const httpCode = state.status && state.status.box_append_only_http;
      const probeLabel = httpCode
        ? `DELETE → HTTP ${httpCode} (${state.status.box_append_only_enforced ? "denied" : "allowed"})`
        : "unprobed";
      const stepRows = (run.steps || [])
        .map(
          (s) => `<tr>
            <td class="mono">${esc(s.step)}</td>
            <td><span class="status-chip status-${s.status === "ok" ? "OK" : s.status === "fail" || s.status === "blocked" ? "DROP" : "ADDED"}">${esc(s.status)}</span></td>
            <td class="num mono">${esc(s.elapsed_ms || 0)} ms</td>
            <td>${esc(s.detail || "")}</td>
          </tr>`
        )
        .join("");
      panel.innerHTML = `
        <div class="meta-grid">
          <div class="meta-item"><span class="k">Box Source File ID</span><span class="v">${esc(run.box_source_file_id || "not uploaded to Box")}</span></div>
          <div class="meta-item"><span class="k">Box Proof JSON ID</span><span class="v">${esc(run.box_proof_json_id || "download locally")}</span></div>
          <div class="meta-item"><span class="k">Box Proof MD ID</span><span class="v">${esc(run.box_proof_md_id || "download locally")}</span></div>
          <div class="meta-item"><span class="k">Box Append-Only Probe</span><span class="v">${esc(probeLabel)}</span></div>
        </div>
        <div class="split-panes">
          <div class="sub-pane">
            <div class="sub-pane-head mono"><span>6-STEP TRACE</span><span>${esc((run.steps || []).length)} events</span></div>
            <div class="sub-pane-body">
              <table class="data-table"><thead><tr><th>Step</th><th>Status</th><th class="num">Duration</th><th>Detail</th></tr></thead><tbody>${stepRows}</tbody></table>
            </div>
          </div>
          <div class="sub-pane">
            <div class="sub-pane-head mono"><span>PROOF CERTIFICATE JSON</span><span>v1.0</span></div>
            <div class="sub-pane-body"><pre class="code-box" style="margin:0;border:none;padding:0;">${esc(JSON.stringify(run.proof_certificate || {}, null, 2))}</pre></div>
          </div>
        </div>
        ${isoFooter}
      `;
    }
  }

  function renderLedger() {
    $("ledger-count").textContent = `${state.runs.length} recorded`;
    const tbody = $("ledger-tbody");
    if (!state.runs.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="muted">No Box runs recorded yet. Use Owner Sync to audit Backstop/Inbox.</td></tr>`;
      return;
    }
    tbody.innerHTML = state.runs
      .map((r) => {
        const selected = !state.activeRunIsLive && r.run_id === state.selectedRunId ? "selected" : "";
        const rst = r.drill_reset || {};
        const resetLabel = rst.saw_reboot
          ? `${rst.checkpoint_id} · ${rst.restore_wait_ms || 0} ms`
          : rst.mode || "—";
        const agentLabel = r.agent_source === "meta_muse"
          ? `${r.agent_model || "meta"} · ${r.agent_latency_ms || 0} ms`
          : r.agent_source || "—";
        return `<tr class="${selected}" data-run-id="${esc(r.run_id)}">
          <td class="mono muted">${esc(fmtTime(r.checked_at_utc))}</td>
          <td class="mono">${esc(r.archive_name)}</td>
          <td><span class="status-chip status-${esc(r.verdict)}">${esc(r.verdict)}</span></td>
          <td class="mono">${esc(r.box_proof_json_id || "—")}</td>
          <td class="mono">${esc(shortId(r.pinecone_baseline_id || r.pinecone_incident_id))}</td>
          <td class="mono">${esc(agentLabel)}</td>
          <td class="num mono">${esc(resetLabel)}</td>
        </tr>`;
      })
      .join("");
  }

  function renderBaselineBar() {
    const b = state.pinnedBaseline;
    if (!b) {
      $("session-baseline-text").innerHTML = `No baseline pinned. Upload a healthy v1 archive, then click <strong>Pin as Session Baseline</strong> to catch silent rot in v2.`;
      $("clear-baseline-btn").classList.add("hidden");
      $("use-baseline-row").classList.add("hidden");
      return;
    }
    const tCount = Object.keys(b.tables || {}).length;
    $("session-baseline-text").innerHTML = `Pinned <code>${esc(b.archive_name)}</code> · <span class="mono">${esc(b.file_count)} files · ${esc(tCount)} table(s) · ${esc(b.total_rows ?? 0)} rows</span>`;
    $("clear-baseline-btn").classList.remove("hidden");
    $("use-baseline-row").classList.remove("hidden");
  }

  function triggerDownload(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadActiveProof(kind) {
    const run = state.activeRun;
    if (!run) return;
    if (!state.activeRunIsLive && run.run_id && run.mode === "box_sync") {
      window.open(`/api/runs/${encodeURIComponent(run.run_id)}/proof.${kind}`, "_blank", "noopener");
      return;
    }
    const stem = `${run.backup_series || "backstop"}-${(run.verdict || "run").toLowerCase()}`;
    if (kind === "json") {
      triggerDownload(
        `${stem}.backstop-proof.json`,
        JSON.stringify(run.proof_certificate || {}, null, 2),
        "application/json;charset=utf-8"
      );
    } else {
      const md = run.proof_markdown || `# Backstop Restore Proof — ${run.archive_name}\n\nVerdict: ${run.verdict}\n`;
      triggerDownload(`${stem}.backstop-proof.md`, md, "text/markdown;charset=utf-8");
    }
  }

  function setBusyState(busy, label) {
    state.running = busy;
    const drillBtn = $("run-drill-btn");
    const uploadBtn = $("run-upload-btn");
    drillBtn.disabled = busy;
    drillBtn.textContent = busy && label === "builtin" ? "Running on Sprite…" : "Run Live Fire Drill";
    uploadBtn.disabled = busy || !state.pendingFile;
    uploadBtn.textContent = busy && label === "upload" ? "Restoring on Sprite…" : "Test-Restore in Drill Sprite";
  }

  function cancelActiveStreams() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    if (state.uploadAbort) {
      state.uploadAbort.abort();
      state.uploadAbort = null;
    }
  }

  function startFireDrill(scenarioOverride) {
    if (scenarioOverride) {
      state.selectedScenario = scenarioOverride;
      for (const p of document.querySelectorAll(".scenario-btn")) {
        p.classList.toggle("active", p.dataset.scenario === scenarioOverride);
      }
      const activePill = document.querySelector(`.scenario-btn[data-scenario="${scenarioOverride}"]`);
      if (activePill) {
        $("download-selected-sample").href = `/api/samples/${encodeURIComponent(activePill.dataset.sample)}`;
      }
    }

    cancelActiveStreams();
    setBanner("drill-alert", "");
    setBanner("queue-banner", "");
    setBusyState(true, "builtin");
    const pill = document.querySelector(`.scenario-btn[data-scenario="${state.selectedScenario}"]`);
    const label = (pill && pill.dataset.sample) || state.selectedScenario;
    resetPipelineForLive(label);

    const es = new EventSource(`/api/fire-drill/stream?scenario=${encodeURIComponent(state.selectedScenario)}`);
    state.eventSource = es;

    const finish = () => {
      setBanner("queue-banner", "");
      setBusyState(false, "");
      if (state.eventSource) {
        state.eventSource.close();
        state.eventSource = null;
      }
    };

    es.addEventListener("queued", (e) => {
      try {
        const d = JSON.parse(e.data);
        setBanner("queue-banner", d.message || "Waiting for backstop-drill checkpoint wipe to finish…");
      } catch (_) {}
    });

    es.addEventListener("step", (e) => {
      setBanner("queue-banner", "");
      try {
        applyStepEvent(JSON.parse(e.data));
      } catch (_) {}
    });

    es.addEventListener("result", (e) => {
      try {
        renderActiveRun(JSON.parse(e.data), true);
        renderLedger();
      } catch (_) {}
      refreshStatus();
    });

    es.addEventListener("done", finish);

    es.addEventListener("error", (e) => {
      let msg = "Live drill stream interrupted. Retry in a few seconds.";
      if (e && e.data) {
        try {
          msg = JSON.parse(e.data).error || msg;
        } catch (_) {}
      }
      setBanner("drill-alert", msg);
      finish();
    });
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || "");
        const comma = res.indexOf(",");
        resolve(comma >= 0 ? res.slice(comma + 1) : res);
      };
      reader.onerror = () => reject(new Error("Could not read selected file."));
      reader.readAsDataURL(file);
    });
  }

  function stageFile(file, autoRun) {
    setBanner("drill-alert", "");
    if (!file) return;
    if (!isValidArchiveName(file.name)) {
      setBanner("drill-alert", `Unsupported file type: ${file.name}. Allowed: .zip, .tar.gz, .tgz, .tar`);
      return;
    }
    if (file.size === 0) {
      setBanner("drill-alert", "Selected archive is empty.");
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setBanner("drill-alert", `Archive (${fmtBytes(file.size)}) exceeds the 5 MiB public upload limit.`);
      return;
    }
    state.pendingFile = file;
    $("desk-file-title").textContent = file.name;
    $("desk-file-meta").textContent = `${fmtBytes(file.size)} · ready to restore inside backstop-drill`;
    $("run-upload-btn").disabled = state.running;
    if (autoRun) {
      navigate("desk", { mode: "upload" });
      startUploadDrill();
    }
  }

  async function startUploadDrill() {
    if (!state.pendingFile) return;
    cancelActiveStreams();
    setBanner("drill-alert", "");
    setBanner("queue-banner", "");
    setBusyState(true, "upload");
    resetPipelineForLive(state.pendingFile.name);

    const controller = new AbortController();
    state.uploadAbort = controller;

    try {
      const b64 = await fileToBase64(state.pendingFile);
      const payload = {
        archive_name: state.pendingFile.name,
        archive_base64: b64,
      };
      if (state.pinnedBaseline && $("use-baseline-check").checked) {
        payload.baseline_snapshot = state.pinnedBaseline;
      }

      const resp = await fetch("/api/fire-drill/upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!resp.ok) {
        let errText = `Upload rejected (HTTP ${resp.status}).`;
        try {
          const data = await resp.json();
          if (data && data.error) errText = data.error;
        } catch (_) {}
        setBanner("drill-alert", errText);
        return;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split("\n\n");
        buf = blocks.pop() || "";
        for (const block of blocks) {
          let ev = "message";
          let dataLine = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) ev = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;
          const parsed = JSON.parse(dataLine);
          if (ev === "queued") {
            setBanner("queue-banner", parsed.message || "Waiting for backstop-drill checkpoint wipe to finish…");
          } else if (ev === "step") {
            setBanner("queue-banner", "");
            applyStepEvent(parsed);
          } else if (ev === "result") {
            renderActiveRun(parsed, true);
            renderLedger();
            refreshStatus();
          } else if (ev === "error") {
            setBanner("drill-alert", parsed.error || "Upload restore drill failed.");
          }
        }
      }
    } catch (err) {
      if (err && err.name !== "AbortError") {
        setBanner("drill-alert", err.message || "Upload failed.");
      }
    } finally {
      state.uploadAbort = null;
      setBanner("queue-banner", "");
      setBusyState(false, "");
    }
  }

  function wireDropzone(zoneId, inputId, browseId, autoRun) {
    const zone = $(zoneId);
    const input = $(inputId);
    const browse = $(browseId);

    const openPicker = () => input.click();
    browse.addEventListener("click", (e) => {
      e.stopPropagation();
      openPicker();
    });
    zone.addEventListener("click", openPicker);
    zone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openPicker();
      }
    });
    input.addEventListener("change", () => {
      const file = input.files && input.files[0];
      if (file) stageFile(file, autoRun);
      input.value = "";
    });
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      zone.classList.add("dragover");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("dragover");
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) stageFile(file, autoRun);
    });
  }

  function openOwnerModal() {
    $("owner-modal").classList.remove("hidden");
    $("owner-sync-out").classList.add("hidden");
    $("owner-pass").focus();
  }

  async function refreshStatus() {
    try {
      const resp = await fetch("/api/status");
      if (resp.ok) {
        renderTelemetry(await resp.json());
        renderWalkthrough();
      }
    } catch (_) {}
  }

  async function loadInitialData() {
    try {
      const [statusResp, runsResp] = await Promise.all([
        fetch("/api/status"),
        fetch("/api/runs"),
      ]);
      if (statusResp.ok) renderTelemetry(await statusResp.json());
      if (runsResp.ok) {
        const data = await runsResp.json();
        state.runs = data.runs || [];
        const rotRun = state.runs.find((r) => r.verdict === "SILENT_ROT") || state.runs[0];
        if (rotRun) {
          state.selectedRunId = rotRun.run_id;
          renderActiveRun(rotRun, false);
        }
        renderLandingHeroCard();
        renderWalkthrough();
        renderLandingSchemaWindow();
        renderLedger();
      }
    } catch (err) {
      setBanner("drill-alert", `Failed to load Backstop status: ${err.message}`);
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    navigate(state.route, { fromPop: true, keepScroll: true });
    renderWalkthrough();
    renderLandingSchemaWindow();
    renderBaselineBar();

    window.addEventListener("popstate", () => {
      navigate(window.location.pathname === "/desk" ? "desk" : "landing", { fromPop: true });
    });

    for (const link of document.querySelectorAll("[data-route]")) {
      link.addEventListener("click", (e) => {
        e.preventDefault();
        navigate(link.dataset.route);
      });
    }

    const goHow = (e) => {
      e.preventDefault();
      navigate("landing", { scrollTo: "how-it-works" });
    };
    $("nav-how").addEventListener("click", goHow);
    $("footer-how").addEventListener("click", goHow);

    $("nav-cta").addEventListener("click", () => navigate("desk", { mode: "builtin" }));
    $("hero-open-desk").addEventListener("click", () => navigate("desk", { mode: "builtin" }));
    $("hero-open-upload").addEventListener("click", () => navigate("desk", { mode: "upload" }));
    $("mod1-desk-btn").addEventListener("click", () => navigate("desk", { mode: "builtin" }));
    $("mod1-ledger-btn").addEventListener("click", () => navigate("desk", { scrollTo: "ledger" }));
    $("mod2-upload-btn").addEventListener("click", () => navigate("desk", { mode: "upload" }));
    $("cta-open-desk").addEventListener("click", () => navigate("desk", { mode: "builtin" }));
    $("cta-open-upload").addEventListener("click", () => navigate("desk", { mode: "upload" }));
    $("footer-upload-btn").addEventListener("click", () => navigate("desk", { mode: "upload" }));
    $("footer-owner-btn").addEventListener("click", openOwnerModal);

    $("hero-run-live").addEventListener("click", () => {
      navigate("desk", { mode: "builtin" });
      startFireDrill("silent_rot");
    });

    for (const btn of document.querySelectorAll("[data-quick-drill]")) {
      btn.addEventListener("click", () => {
        navigate("desk", { mode: "builtin" });
        startFireDrill(btn.dataset.quickDrill);
      });
    }

    for (const item of document.querySelectorAll(".walk-item")) {
      item.addEventListener("click", (e) => {
        const actionEl = e.target.closest("[data-walk-action]");
        if (actionEl && item.classList.contains("active")) {
          e.stopPropagation();
          const act = actionEl.dataset.walkAction;
          if (act === "drill") {
            navigate("desk", { mode: "builtin" });
            startFireDrill("silent_rot");
          } else if (act === "ledger") {
            navigate("desk", { scrollTo: "ledger" });
          } else {
            navigate("desk", { mode: "builtin" });
          }
          return;
        }
        state.activeWalk = Number(item.dataset.walk);
        renderWalkthrough();
      });
    }

    const telBtn = $("telemetry-toggle");
    const telPop = $("telemetry-popover");
    telBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = telPop.classList.toggle("hidden") === false;
      telBtn.setAttribute("aria-expanded", open ? "true" : "false");
    });
    document.addEventListener("click", (e) => {
      if (!telPop.contains(e.target) && e.target !== telBtn && !telBtn.contains(e.target)) {
        telPop.classList.add("hidden");
        telBtn.setAttribute("aria-expanded", "false");
      }
    });

    for (const btn of document.querySelectorAll(".mode-btn")) {
      btn.addEventListener("click", () => setDeskMode(btn.dataset.mode));
    }

    for (const pill of document.querySelectorAll(".scenario-btn")) {
      pill.addEventListener("click", () => {
        for (const p of document.querySelectorAll(".scenario-btn")) p.classList.remove("active");
        pill.classList.add("active");
        state.selectedScenario = pill.dataset.scenario;
        $("download-selected-sample").href = `/api/samples/${encodeURIComponent(pill.dataset.sample)}`;
      });
    }

    $("run-drill-btn").addEventListener("click", () => startFireDrill());
    $("run-upload-btn").addEventListener("click", () => startUploadDrill());

    $("contrast-toggle-btn").addEventListener("click", () => {
      state.contrastShowHealthy = !state.contrastShowHealthy;
      const targetName = state.contrastShowHealthy ? "life-ledger-w1.tar.gz" : "life-ledger-w2-silent-rot.tar.gz";
      const match = state.runs.find((r) => r.archive_name === targetName);
      if (match) {
        state.selectedRunId = match.run_id;
        renderActiveRun(match, false);
        renderLedger();
        $("contrast-toggle-btn").textContent = state.contrastShowHealthy ? "Show w2 (Silent Rot)" : "Compare w1 vs. w2";
      }
    });

    $("pin-baseline-btn").addEventListener("click", () => {
      const r = state.activeRun;
      if (!r || !r.snapshot) return;
      state.pinnedBaseline = {
        archive_name: r.archive_name,
        backup_series: r.backup_series,
        file_count: r.snapshot.file_count || 0,
        folders: r.snapshot.folders || [],
        tables: r.snapshot.tables || {},
        total_rows: r.snapshot.total_rows || 0,
      };
      $("use-baseline-check").checked = true;
      renderBaselineBar();
      setDeskMode("upload");
    });

    $("clear-baseline-btn").addEventListener("click", () => {
      state.pinnedBaseline = null;
      renderBaselineBar();
    });

    $("dl-proof-json").addEventListener("click", () => downloadActiveProof("json"));
    $("dl-proof-md").addEventListener("click", () => downloadActiveProof("md"));

    for (const btn of document.querySelectorAll(".tab-btn")) {
      btn.addEventListener("click", () => {
        state.activeTab = btn.dataset.tab;
        renderInspectorTab();
      });
    }

    $("ledger-tbody").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-run-id]");
      if (!tr) return;
      const run = state.runs.find((r) => r.run_id === tr.dataset.runId);
      if (!run) return;
      state.selectedRunId = run.run_id;
      renderActiveRun(run, false);
      renderLedger();
      $("verdict-banner").scrollIntoView({ behavior: "smooth", block: "nearest" });
    });

    wireDropzone("landing-dropzone", "landing-file-input", "landing-browse-btn", true);
    wireDropzone("desk-dropzone", "desk-file-input", "desk-browse-btn", false);

    $("owner-sync-open").addEventListener("click", openOwnerModal);
    $("owner-sync-close").addEventListener("click", () => $("owner-modal").classList.add("hidden"));
    $("owner-modal").addEventListener("click", (e) => {
      if (e.target === $("owner-modal")) $("owner-modal").classList.add("hidden");
    });

    $("owner-sync-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const out = $("owner-sync-out");
      const btn = $("owner-sync-submit");
      btn.disabled = true;
      btn.textContent = "Syncing Box…";
      out.classList.remove("hidden");
      out.textContent = "Contacting Box Inbox, Pinecone, Meta Muse, and backstop-drill…";
      try {
        const resp = await fetch("/api/owner/sync", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Owner-Passphrase": $("owner-pass").value,
          },
          body: JSON.stringify({ force: $("owner-force").checked }),
        });
        const data = await resp.json();
        out.textContent = JSON.stringify(data, null, 2);
        if (resp.ok) loadInitialData();
      } catch (err) {
        out.textContent = `Error: ${err.message}`;
      } finally {
        btn.disabled = false;
        btn.textContent = "Run Live Box Sync";
      }
    });

    document.addEventListener("keydown", (e) => {
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        if (e.key === "Escape") $("owner-modal").classList.add("hidden");
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "escape") {
        $("owner-modal").classList.add("hidden");
        telPop.classList.add("hidden");
      } else if (key === "h") {
        navigate("landing");
      } else if (key === "d") {
        navigate("desk", { mode: "builtin" });
      } else if (key === "u") {
        navigate("desk", { mode: "upload" });
      } else if (key === "o") {
        openOwnerModal();
      }
    });

    loadInitialData();
  });
})();
