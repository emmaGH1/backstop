(() => {
  "use strict";

  const state = {
    runs: [],
    status: null,
    selectedScenario: "silent_rot",
    selectedRunId: null,
    activeTab: "diff",
    contrastShowHealthy: false,
    eventSource: null,
    running: false,
  };

  const STEP_KEYS = [
    "ingest",
    "unpack",
    "pinecone_lookup",
    "agent_verify",
    "policy_and_proof",
    "checkpoint_reset",
  ];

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

  function shortId(id) {
    if (!id) return "—";
    const s = String(id);
    return s.length > 18 ? s.slice(0, 10) + "…" + s.slice(-6) : s;
  }

  function showAlert(msg) {
    const bar = $("drill-alert");
    if (!msg) {
      bar.classList.add("hidden");
      bar.textContent = "";
      return;
    }
    bar.textContent = msg;
    bar.classList.remove("hidden");
  }

  function renderStatus(data) {
    state.status = data;
    const names = (data.connectors || []).map((c) => c.provider).join(" + ") || "none";
    const ctrlPill = $("ctrl-pill");
    ctrlPill.textContent = `ctrl: ${data.ctrl_env_secrets} env keys · ${names}`;
    ctrlPill.className = "pill " + (data.ctrl_env_secrets === 0 ? "ok" : "bad");

    const d = data.drill || {};
    const drillPill = $("drill-pill");
    if (d.ok) {
      const cp = d.checkpoint_id ? ` · cp ${d.checkpoint_id}` : "";
      drillPill.textContent = `drill: ${d.egress_policy} · ${d.env_secret_count} keys · boot ${d.boot_id || "?"}${cp}`;
      drillPill.className = "pill ok";
    } else {
      drillPill.textContent = "drill: unreachable";
      drillPill.className = "pill bad";
    }

    const c = data.counts || {};
    $("m-total").textContent = String(c.total_runs ?? 0);
    $("m-verified").textContent = String(c.verified ?? 0);
    $("m-rot").textContent = String(c.silent_rot ?? 0);
    $("m-bad").textContent = String((c.corrupt ?? 0) + (c.quarantined ?? 0));
    $("m-proofs").textContent = String(c.box_proofs_uploaded ?? 0);
    const httpCode = data.box_append_only_http;
    $("m-proofs-label").textContent = httpCode
      ? `Box Proofs (DELETE ${httpCode})`
      : "Box Proofs Uploaded";
    if (httpCode) {
      const when = fmtTime(data.box_append_only_checked_at);
      $("ledger-subtitle").innerHTML = `Real runs audited from <code>Backstop/Inbox</code> with append-only proof certificates in <code>Backstop/Proofs</code> (DELETE probed HTTP <code>${esc(httpCode)}</code> at <code>${esc(when)}</code> UTC).`;
    }
  }

  function buildDiffRows(diff, snapshot) {
    const rows = [];
    if (diff && diff.has_baseline) {
      const tableDiffs = diff.table_diffs || {};
      for (const [tbl, td] of Object.entries(tableDiffs)) {
        const cls = td.status === "DROP" || td.status === "MISSING" ? "diff-row-drop" : "diff-row-ok";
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
          `<tr class="${fStatus === "DROP" ? "diff-row-drop" : "diff-row-ok"}">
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

    const tables = (snapshot && snapshot.tables) || {};
    for (const [tbl, cnt] of Object.entries(tables)) {
      rows.push(
        `<tr class="diff-row-ok">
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
        `<tr class="diff-row-ok">
          <td class="mono">total_files</td>
          <td class="num mono">—</td>
          <td class="num mono">${esc(files)}</td>
          <td class="num mono">${files ? "no prior baseline" : "blocked"}</td>
          <td><span class="status-chip status-${files ? "OK" : "MISSING"}">${files ? "INFO" : "ABORTED"}</span></td>
        </tr>`
      );
    }
    return rows.join("");
  }

  function resetStepsForLive() {
    for (const key of STEP_KEYS) {
      const li = document.querySelector(`.step-row[data-step="${key}"]`);
      if (!li) continue;
      li.dataset.state = key === "ingest" ? "running" : "idle";
      li.querySelector(".step-state").textContent = key === "ingest" ? "running" : "queued";
      li.querySelector(".step-ms").textContent = "";
      li.querySelector(".step-detail").textContent = key === "ingest" ? "Starting live drill on backstop-drill…" : "Waiting…";
    }
    $("verdict-banner").className = "verdict-banner verdict-neutral";
    $("verdict-word").textContent = "RUNNING…";
    $("naive-tar-status").textContent = "—";
    $("stage-reasons").innerHTML = `<span class="muted">Streaming live events from backstop-ctrl → backstop-drill…</span>`;
  }

  function applyStepEvent(evt) {
    const li = document.querySelector(`.step-row[data-step="${evt.step}"]`);
    if (!li) return;
    li.dataset.state = evt.status || "ok";
    li.querySelector(".step-state").textContent = evt.status || "ok";
    li.querySelector(".step-ms").textContent = evt.elapsed_ms ? `${evt.elapsed_ms} ms` : "";
    li.querySelector(".step-detail").textContent = evt.detail || "";
    const idx = STEP_KEYS.indexOf(evt.step);
    if (idx >= 0 && idx + 1 < STEP_KEYS.length) {
      const nextLi = document.querySelector(`.step-row[data-step="${STEP_KEYS[idx + 1]}"]`);
      if (nextLi && nextLi.dataset.state === "idle") {
        nextLi.dataset.state = "running";
        nextLi.querySelector(".step-state").textContent = "running";
      }
    }
  }

  function renderRunInStage(run, isLive) {
    const badge = $("stage-source-badge");
    badge.textContent = isLive ? "Live Fire Drill" : "Recorded Box Run";
    badge.className = "source-badge" + (isLive ? " live" : "");
    $("stage-archive-label").textContent = run.archive_name || "—";

    const stepsMap = {};
    for (const s of run.steps || []) stepsMap[s.step] = s;
    for (const key of STEP_KEYS) {
      const li = document.querySelector(`.step-row[data-step="${key}"]`);
      if (!li) continue;
      const evt = stepsMap[key];
      if (!evt) {
        li.dataset.state = "idle";
        li.querySelector(".step-state").textContent = "—";
        li.querySelector(".step-ms").textContent = "";
        li.querySelector(".step-detail").textContent = "Not recorded";
      } else {
        li.dataset.state = evt.status || "ok";
        li.querySelector(".step-state").textContent = evt.status || "ok";
        li.querySelector(".step-ms").textContent = evt.elapsed_ms ? `${evt.elapsed_ms} ms` : "";
        li.querySelector(".step-detail").textContent = evt.detail || "";
      }
    }

    const v = run.verdict || "—";
    $("verdict-banner").className = `verdict-banner verdict-${v}`;
    $("verdict-word").textContent = v;

    if (v === "SILENT_ROT") {
      $("naive-tar-status").textContent = "exit 0 (MISSED)";
      $("naive-tar-status").className = "compare-v mono fail-text";
    } else if (v === "VERIFIED") {
      $("naive-tar-status").textContent = "exit 0 (OK)";
      $("naive-tar-status").className = "compare-v mono pass-text";
    } else if (v === "CORRUPT") {
      $("naive-tar-status").textContent = "CRC error";
      $("naive-tar-status").className = "compare-v mono fail-text";
    } else if (v === "QUARANTINED") {
      const hasZipSlip = (run.security_alarms || []).some((a) => a.code === "ZIP_SLIP");
      $("naive-tar-status").textContent = hasZipSlip ? "traversal risk" : "canary tripped";
      $("naive-tar-status").className = "compare-v mono fail-text";
    } else {
      $("naive-tar-status").textContent = "—";
      $("naive-tar-status").className = "compare-v mono";
    }

    const reasons = run.reasons || [];
    $("stage-reasons").innerHTML = reasons.length
      ? `<ul>${reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>`
      : `<span class="muted">No issues recorded.</span>`;

    $("diff-baseline-ref").textContent = run.pinecone_baseline_id
      ? `baseline: ${shortId(run.pinecone_baseline_id)}`
      : "first baseline";
    $("diff-tbody").innerHTML = buildDiffRows(run.structural_diff, run.snapshot);

    const iso = run.drill_isolation || {};
    const rst = run.drill_reset || {};
    $("iso-keys").textContent = String(iso.env_secret_count ?? 0);
    $("iso-cp").textContent = rst.checkpoint_id || "—";
    if (rst.boot_id_before && rst.boot_id_after) {
      $("iso-boot").textContent = `${rst.boot_id_before} → ${rst.boot_id_after} (${rst.restore_wait_ms || 0} ms)`;
    } else if (rst.mode === "scratch_wipe") {
      $("iso-boot").textContent = "scratch wiped";
    } else {
      $("iso-boot").textContent = "—";
    }
  }

  function renderLedger() {
    const tbody = $("ledger-tbody");
    if (!state.runs.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="muted">No Box runs recorded yet. Use Owner Sync to audit Backstop/Inbox.</td></tr>`;
      return;
    }
    tbody.innerHTML = state.runs
      .map((r) => {
        const selected = r.run_id === state.selectedRunId ? "selected" : "";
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

  function renderInspectorTab() {
    const run = state.runs.find((r) => r.run_id === state.selectedRunId);
    const card = $("inspector-card");
    if (!run) {
      card.classList.add("hidden");
      return;
    }
    card.classList.remove("hidden");
    $("insp-title").textContent = `${run.archive_name} — ${run.verdict}`;
    $("insp-links").innerHTML = `
      <a href="/api/runs/${encodeURIComponent(run.run_id)}/proof.json" target="_blank" rel="noopener">proof.json</a>
      <a href="/api/runs/${encodeURIComponent(run.run_id)}/proof.md" target="_blank" rel="noopener">proof.md</a>
    `;

    for (const btn of document.querySelectorAll(".tab-btn")) {
      btn.classList.toggle("active", btn.dataset.tab === state.activeTab);
    }

    const panel = $("tab-content");
    if (state.activeTab === "diff") {
      panel.innerHTML = `
        <div class="meta-grid">
          <div class="meta-item"><span class="k">Run ID</span><span class="v">${esc(run.run_id)}</span></div>
          <div class="meta-item"><span class="k">Backup Series</span><span class="v">${esc(run.backup_series)}</span></div>
          <div class="meta-item"><span class="k">SHA-256</span><span class="v">${esc((run.archive_sha256 || "").slice(0, 24))}…</span></div>
          <div class="meta-item"><span class="k">Baseline Updated</span><span class="v">${run.baseline_updated ? "true (Pinecone baselines)" : "false (isolated to incidents)"}</span></div>
        </div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>Artifact</th><th class="num">Baseline</th><th class="num">Restored</th><th class="num">Delta</th><th>Status</th></tr></thead>
            <tbody>${buildDiffRows(run.structural_diff, run.snapshot)}</tbody>
          </table>
        </div>
        <pre class="code-box">${esc((run.reasons || []).join("\n") || "No regressions.")}</pre>
      `;
    } else if (state.activeTab === "agent") {
      const usage = run.agent_usage || {};
      const reasoning = (usage.completion_tokens_details || {}).reasoning_tokens ?? "—";
      panel.innerHTML = `
        <div class="meta-grid">
          <div class="meta-item"><span class="k">Source</span><span class="v">${esc(run.agent_source || "—")}</span></div>
          <div class="meta-item"><span class="k">Model</span><span class="v">${esc(run.agent_model || "—")}</span></div>
          <div class="meta-item"><span class="k">Latency</span><span class="v">${esc(run.agent_latency_ms || 0)} ms</span></div>
          <div class="meta-item"><span class="k">Tokens (total / reasoning)</span><span class="v">${esc(usage.total_tokens ?? "—")} / ${esc(reasoning)}</span></div>
        </div>
        <strong>Generated Python Verification Script</strong>
        <pre class="code-box">${esc(run.agent_script || "# Script skipped (archive blocked or corrupt before execution)")}</pre>
        <strong style="display:block;margin-top:12px;">Execution Stdout (exit ${esc(run.agent_exit_code ?? "—")})</strong>
        <pre class="code-box">${esc(run.agent_stdout || run.agent_stderr || "(no output)")}</pre>
      `;
    } else if (state.activeTab === "proof") {
      const httpCode = state.status && state.status.box_append_only_http;
      const probeLabel = httpCode
        ? `DELETE → HTTP ${httpCode} (${state.status.box_append_only_enforced ? "denied" : "allowed"})`
        : "Not yet probed";
      panel.innerHTML = `
        <div class="meta-grid">
          <div class="meta-item"><span class="k">Box Source File ID</span><span class="v">${esc(run.box_source_file_id || "—")}</span></div>
          <div class="meta-item"><span class="k">Box Proof JSON ID</span><span class="v">${esc(run.box_proof_json_id || "—")}</span></div>
          <div class="meta-item"><span class="k">Box Proof Markdown ID</span><span class="v">${esc(run.box_proof_md_id || "—")}</span></div>
          <div class="meta-item"><span class="k">Box Append-Only Probe</span><span class="v">${esc(probeLabel)}</span></div>
        </div>
        <pre class="code-box">${esc(JSON.stringify(run.proof_certificate || {}, null, 2))}</pre>
      `;
    } else if (state.activeTab === "trace") {
      const rst = run.drill_reset || {};
      const rows = (run.steps || [])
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
          <div class="meta-item"><span class="k">Reset Mode</span><span class="v">${esc(rst.mode || "—")}</span></div>
          <div class="meta-item"><span class="k">Checkpoint</span><span class="v">${esc(rst.checkpoint_id || "—")}</span></div>
          <div class="meta-item"><span class="k">Boot ID Transition</span><span class="v">${esc(rst.boot_id_before || "—")} → ${esc(rst.boot_id_after || "—")}</span></div>
          <div class="meta-item"><span class="k">Reboot Verified</span><span class="v">${rst.saw_reboot ? "true" : "false"} (${esc(rst.restore_wait_ms || 0)} ms)</span></div>
        </div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>Step</th><th>Status</th><th class="num">Duration</th><th>Detail</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      `;
    }
  }

  function startFireDrill() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    showAlert("");
    state.running = true;
    const btn = $("run-drill-btn");
    btn.disabled = true;
    btn.textContent = "Running on Sprite…";
    $("stage-source-badge").textContent = "Live Fire Drill";
    $("stage-source-badge").className = "source-badge live";
    resetStepsForLive();

    const url = `/api/fire-drill/stream?scenario=${encodeURIComponent(state.selectedScenario)}`;
    const es = new EventSource(url);
    state.eventSource = es;

    const finish = () => {
      state.running = false;
      btn.disabled = false;
      btn.textContent = "Run Live Fire Drill";
      if (state.eventSource) {
        state.eventSource.close();
        state.eventSource = null;
      }
    };

    es.addEventListener("step", (e) => {
      try {
        applyStepEvent(JSON.parse(e.data));
      } catch (_) {}
    });

    es.addEventListener("result", (e) => {
      try {
        renderRunInStage(JSON.parse(e.data), true);
      } catch (_) {}
      refreshStatus();
    });

    es.addEventListener("done", () => finish());

    es.addEventListener("error", (e) => {
      let msg = "Live drill stream interrupted (backstop-drill may be busy rebooting). Retry in a few seconds.";
      if (e && e.data) {
        try {
          msg = JSON.parse(e.data).error || msg;
        } catch (_) {}
      }
      showAlert(msg);
      finish();
    });
  }

  async function refreshStatus() {
    try {
      const resp = await fetch("/api/status");
      if (resp.ok) renderStatus(await resp.json());
    } catch (_) {}
  }

  async function loadInitialData() {
    try {
      const [statusResp, runsResp] = await Promise.all([
        fetch("/api/status"),
        fetch("/api/runs"),
      ]);
      if (statusResp.ok) renderStatus(await statusResp.json());
      if (runsResp.ok) {
        const data = await runsResp.json();
        state.runs = data.runs || [];
        const rotRun = state.runs.find((r) => r.verdict === "SILENT_ROT") || state.runs[0];
        if (rotRun) {
          state.selectedRunId = rotRun.run_id;
          renderRunInStage(rotRun, false);
        }
        renderLedger();
        renderInspectorTab();
      }
    } catch (err) {
      showAlert("Failed to load Backstop status: " + err.message);
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    for (const pill of document.querySelectorAll(".scenario-btn")) {
      pill.addEventListener("click", () => {
        for (const p of document.querySelectorAll(".scenario-btn")) p.classList.remove("active");
        pill.classList.add("active");
        state.selectedScenario = pill.dataset.scenario;
      });
    }

    $("run-drill-btn").addEventListener("click", startFireDrill);

    $("contrast-toggle-btn").addEventListener("click", () => {
      state.contrastShowHealthy = !state.contrastShowHealthy;
      const targetName = state.contrastShowHealthy ? "life-ledger-w1.tar.gz" : "life-ledger-w2-silent-rot.tar.gz";
      const match = state.runs.find((r) => r.archive_name === targetName);
      if (match) {
        state.selectedRunId = match.run_id;
        renderRunInStage(match, false);
        renderLedger();
        renderInspectorTab();
        $("contrast-toggle-btn").textContent = state.contrastShowHealthy ? "Show w2 (Silent Rot)" : "Compare w1 vs. w2";
      }
    });

    $("ledger-tbody").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-run-id]");
      if (!tr) return;
      state.selectedRunId = tr.dataset.runId;
      const run = state.runs.find((r) => r.run_id === state.selectedRunId);
      if (run) {
        renderRunInStage(run, false);
        renderLedger();
        renderInspectorTab();
      }
    });

    for (const btn of document.querySelectorAll(".tab-btn")) {
      btn.addEventListener("click", () => {
        state.activeTab = btn.dataset.tab;
        renderInspectorTab();
      });
    }

    $("owner-sync-open").addEventListener("click", () => {
      $("owner-modal").classList.remove("hidden");
      $("owner-sync-out").classList.add("hidden");
    });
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
        out.textContent = "Error: " + err.message;
      } finally {
        btn.disabled = false;
        btn.textContent = "Run Live Box Sync";
      }
    });

    loadInitialData();
  });
})();
