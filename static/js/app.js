/* ==========================================================================
   SEA-SPOOF — front-end controller
   - Hash router: #riset (default) | #uji-audio
   - Upload queue: validasi, durasi via <audio>, pratinjau mini, analisis batch
   - Hasil: waveform canvas (Web Audio API), pemutar sinkron, meter threshold EER
   ========================================================================== */
(function () {
  'use strict';

  /* ----------------------------- helpers ----------------------------- */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const studio = $('#studio');
  if (!studio) return;

  const MAX_MB = parseFloat(studio.dataset.maxMb || '10');
  const MAX_FILES = parseInt(studio.dataset.maxFiles || '10', 10);
  const THRESHOLD_PCT = parseFloat(studio.dataset.thresholdPct || '28.86');
  const ALLOWED_EXT = ['wav', 'flac', 'mp3', 'ogg', 'm4a', 'webm'];
  const MAX_BYTES = MAX_MB * 1024 * 1024;

  const fmt2 = (n) => Number(n).toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmt3 = (n) => Number(n).toLocaleString('id-ID', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  const fmtDur = (sec) => {
    const s = Number(sec);
    if (!isFinite(s) || s <= 0) return '0,00';
    if (s < 60) return fmt2(s);
    const m = Math.floor(s / 60);
    const r = s - m * 60;
    return m + ':' + (r < 10 ? '0' : '') + r.toFixed(2);
  };
  const extOf = (name) => {
    const i = name.lastIndexOf('.');
    return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
  };
  const baseName = (name) => (name.length > 42 ? name.slice(0, 26) + '…' + name.slice(-12) : name);
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  /* ==========================================================================
     1. ROUTER — dua view tanpa reload, hash #riset / #uji-audio
     ========================================================================== */
  const VIEWS = {
    'riset': $('#view-riset'),
    'uji-audio': $('#view-uji-audio')
  };
  const navLinks = $$('.nav-link');
  let currentView = 'riset';

  function setView(name, opts) {
    const target = VIEWS[name] ? name : 'riset';
    if (target !== currentView) {
      Object.keys(VIEWS).forEach((k) => { VIEWS[k].hidden = (k !== target); });
      currentView = target;
      // hentikan pemutaran audio yang sedang aktif saat pindah view
      if (target === 'riset') stopAllPlayers();
    }
    navLinks.forEach((l) => {
      const on = l.dataset.nav === target;
      l.classList.toggle('is-active', on);
      if (on) l.setAttribute('aria-current', 'page'); else l.removeAttribute('aria-current');
    });
    if (!opts || opts.scroll !== false) window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function handleHash() {
    const raw = decodeURIComponent(location.hash.replace(/^#/, ''));
    if (raw === 'uji-audio' || raw === 'riset') {
      setView(raw);
      return;
    }
    // anchor internal View 1 (mis. #bagian-dataset)
    const el = raw ? document.getElementById(raw) : null;
    if (el) {
      if (currentView !== 'riset') setView('riset', { scroll: false });
      navLinks.forEach((l) => {
        const on = l.dataset.nav === 'riset';
        l.classList.toggle('is-active', on);
        if (on) l.setAttribute('aria-current', 'page'); else l.removeAttribute('aria-current');
      });
      requestAnimationFrame(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }));
      return;
    }
    setView('riset');
  }

  window.addEventListener('hashchange', handleHash);
  // nav klik: jika hash sama, paksa pindah view (hashchange tidak terpicu)
  navLinks.forEach((l) => {
    l.addEventListener('click', (ev) => {
      const want = l.dataset.nav;
      if (location.hash.replace('#', '') === want) {
        ev.preventDefault();
        setView(want);
      }
    });
  });
  handleHash();

  /* ==========================================================================
     2. AUDIO PLAYER GLOBAL (satu AudioContext untuk semua kartu)
     ========================================================================== */
  let audioCtx = null;
  function getCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  const players = new Set();
  function stopAllPlayers() { players.forEach((p) => p.stop()); }

  /* ==========================================================================
     3. STATE ANTREAN
     ========================================================================== */
  const dropZone = $('#dropZone');
  const audioInput = $('#audioInput');
  const browseBtn = $('#browseBtn');
  const queuePanel = $('#queuePanel');
  const queueList = $('#fileQueueList');
  const queueCount = $('#queueCount');
  const queueTotal = $('#queueTotal');
  const clearQueueBtn = $('#clearQueueBtn');
  const analyzeBtn = $('#analyzeBtn');
  const clientAlert = $('#clientAlert');
  const uploadPanel = $('#uploadPanel');
  const loadingPanel = $('#loadingPanel');
  const resultsSection = $('#resultsSection');
  const resultsList = $('#resultsList');
  const emptyFilter = $('#emptyFilter');

  let uidSeq = 0;
  const queue = []; // { id, file, name, ext, sizeMB, duration, url, ok, error }
  const fileById = new Map();

  function showAlert(messages) {
    if (!messages || !messages.length) {
      clientAlert.classList.add('hidden');
      clientAlert.textContent = '';
      return;
    }
    clientAlert.innerHTML = messages.map((m) => '<div>' + esc(m) + '</div>').join('');
    clientAlert.classList.remove('hidden');
  }

  function queueValidItems() { return queue.filter((it) => it.ok); }

  function renderQueue() {
    const hasItems = queue.length > 0;
    queuePanel.classList.toggle('hidden', !hasItems);

    const valid = queueValidItems();
    queueCount.textContent = valid.length + ' / ' + MAX_FILES;
    const totalMb = valid.reduce((a, it) => a + it.sizeMB, 0);
    queueTotal.textContent = 'Total ' + fmt2(totalMb) + ' MB · ' + valid.length + ' berkas siap';
    analyzeBtn.disabled = valid.length === 0;

    queueList.innerHTML = '';
    queue.forEach((it, i) => {
      const li = document.createElement('li');
      li.className = 'q-item' + (it.ok ? '' : ' is-invalid');
      li.dataset.id = it.id;

      const idx = document.createElement('span');
      idx.className = 'q-idx mono';
      idx.textContent = String(i + 1).padStart(2, '0');

      const main = document.createElement('div');
      main.className = 'q-main';
      const nm = document.createElement('span');
      nm.className = 'q-name';
      nm.textContent = it.name;
      nm.title = it.name;
      const meta = document.createElement('div');
      meta.className = 'q-meta mono';
      meta.innerHTML =
        '<span data-size>' + fmt2(it.sizeMB) + ' MB</span>' +
        '<span data-dur>' + (it.ok ? (it.duration != null ? fmt2(it.duration) + ' dtk' : 'membaca durasi…') : '—') + '</span>' +
        '<span>' + esc(it.ext.toUpperCase() || 'TANPA EKSTENSI') + '</span>' +
        (it.error ? '<span class="q-err">' + esc(it.error) + '</span>' : '');
      main.appendChild(nm);
      main.appendChild(meta);

      const side = document.createElement('div');
      side.className = 'q-side';
      if (it.ok) {
        const au = document.createElement('audio');
        au.className = 'q-audio';
        au.controls = true;
        au.preload = 'metadata';
        au.src = it.url;
        au.setAttribute('aria-label', 'Pratinjau ' + it.name);
        au.addEventListener('play', () => {
          // hanya satu pratinjau berbunyi pada satu waktu
          $$('.q-audio').forEach((other) => { if (other !== au) other.pause(); });
        });
        side.appendChild(au);
      }
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'q-remove';
      rm.setAttribute('aria-label', 'Hapus ' + it.name + ' dari antrean');
      rm.title = 'Hapus dari antrean';
      rm.innerHTML = '<svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true"><path d="M2 2l10 10M12 2L2 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
      rm.addEventListener('click', () => removeItem(it.id));
      side.appendChild(rm);

      li.appendChild(idx);
      li.appendChild(main);
      li.appendChild(side);
      queueList.appendChild(li);
    });
  }

  function probeDuration(item) {
    // 1) elemen <audio> sementara membaca metadata (cepat, codec apa pun yang didukung browser)
    const probe = new Audio();
    probe.preload = 'metadata';
    let done = false;
    const finish = (d) => {
      if (done) return;
      done = true;
      probe.removeAttribute('src');
      try { probe.load(); } catch (e) { /* noop */ }
      if (isFinite(d) && d > 0) {
        item.duration = d;
        const row = queueList.querySelector('.q-item[data-id="' + item.id + '"] [data-dur]');
        if (row) row.textContent = fmt2(d) + ' dtk';
      } else {
        const row = queueList.querySelector('.q-item[data-id="' + item.id + '"] [data-dur]');
        if (row) row.textContent = 'durasi n/a';
      }
    };
    probe.addEventListener('loadedmetadata', () => {
      if (isFinite(probe.duration)) { finish(probe.duration); return; }
      // sebagian WebM/streaming: duration = Infinity sampai seek
      probe.currentTime = 1e101;
      probe.addEventListener('timeupdate', () => { finish(probe.duration); }, { once: true });
      setTimeout(() => finish(probe.duration), 800);
    }, { once: true });
    probe.addEventListener('error', () => finish(NaN), { once: true });
    probe.src = item.url;
  }

  function addFiles(fileList) {
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return;

    const messages = [];
    const validNow = queueValidItems().length;

    incoming.forEach((file) => {
      const name = file.name || 'audio';
      const ext = extOf(name);
      const sizeMB = file.size / (1024 * 1024);
      const item = {
        id: ++uidSeq,
        file: file,
        name: name,
        ext: ext,
        sizeMB: sizeMB,
        duration: null,
        url: URL.createObjectURL(file),
        ok: true,
        error: ''
      };

      if (ALLOWED_EXT.indexOf(ext) === -1) {
        item.ok = false;
        item.error = 'Format tidak didukung (' + (ext ? ext.toUpperCase() : 'tanpa ekstensi') + '). Gunakan ' + ALLOWED_EXT.map((e) => e.toUpperCase()).join(', ') + '.';
      } else if (file.size === 0) {
        item.ok = false;
        item.error = 'Berkas kosong (0 byte).';
      } else if (file.size > MAX_BYTES) {
        item.ok = false;
        item.error = 'Ukuran ' + fmt2(sizeMB) + ' MB melebihi batas ' + fmt2(MAX_MB) + ' MB per berkas.';
      } else if (validNow + queueValidItems().length >= MAX_FILES) {
        item.ok = false;
        item.error = 'Batas ' + MAX_FILES + ' berkas sekaligus tercapai.';
      }

      if (!item.ok) messages.push(name + ': ' + item.error);
      queue.push(item);
      fileById.set(item.id, item);
      if (item.ok) probeDuration(item);
    });

    if (messages.length) messages.unshift('Sebagian berkas tidak dapat diproses:');
    showAlert(messages);
    renderQueue();
  }

  function removeItem(id) {
    const i = queue.findIndex((q) => q.id === id);
    if (i === -1) return;
    const it = queue[i];
    try { URL.revokeObjectURL(it.url); } catch (e) { /* noop */ }
    queue.splice(i, 1);
    fileById.delete(id);
    renderQueue();
    if (!queue.length) showAlert([]);
  }

  function clearQueue() {
    queue.forEach((it) => { try { URL.revokeObjectURL(it.url); } catch (e) { /* noop */ } });
    queue.length = 0;
    fileById.clear();
    renderQueue();
    showAlert([]);
    if (audioInput) audioInput.value = '';
  }

  /* ---- input events ---- */
  browseBtn.addEventListener('click', (ev) => { ev.stopPropagation(); audioInput.click(); });
  dropZone.addEventListener('click', (ev) => {
    if (ev.target === audioInput) return;
    audioInput.click();
  });
  dropZone.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); audioInput.click(); }
  });
  audioInput.addEventListener('change', () => { addFiles(audioInput.files); audioInput.value = ''; });

  ['dragenter', 'dragover'].forEach((evt) => {
    dropZone.addEventListener(evt, (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      dropZone.classList.add('is-dragover');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    dropZone.addEventListener(evt, (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (evt === 'dragleave' && dropZone.contains(ev.relatedTarget)) return;
      dropZone.classList.remove('is-dragover');
    });
  });
  dropZone.addEventListener('drop', (ev) => {
    const dt = ev.dataTransfer;
    if (dt && dt.files && dt.files.length) addFiles(dt.files);
  });
  // cegah browser membuka berkas bila drop di luar zona
  ['dragover', 'drop'].forEach((evt) => {
    window.addEventListener(evt, (ev) => {
      if (!dropZone.contains(ev.target)) ev.preventDefault();
    });
  });

  clearQueueBtn.addEventListener('click', clearQueue);

  /* ==========================================================================
     4. ANALISIS BATCH (XHR + progress)
     ========================================================================== */
  const loadingStage = $('#loadingStage');
  const loadingPct = $('#loadingPct');
  const loadingFill = $('#loadingFill');
  const loadingNote = $('#loadingNote');

  function setProgress(pct, stage) {
    const p = Math.max(0, Math.min(100, pct));
    loadingFill.style.width = p.toFixed(1) + '%';
    loadingPct.textContent = Math.round(p) + '%';
    if (stage) loadingStage.textContent = stage;
  }

  let lastReport = null; // untuk unduh JSON
  let lastSubmitItems = [];

  analyzeBtn.addEventListener('click', () => {
    const items = queueValidItems();
    if (!items.length) {
      showAlert(['Tidak ada berkas valid di antrean. Tambahkan minimal 1 berkas audio.']);
      return;
    }
    showAlert([]);
    $$('.q-audio').forEach((a) => a.pause());

    const fd = new FormData();
    items.forEach((it) => fd.append('audio_files', it.file, it.name));

    uploadPanel.classList.add('hidden');
    resultsSection.classList.add('hidden');
    loadingPanel.classList.remove('hidden');
    setProgress(2, 'MENGUNGGAH BERKAS');
    loadingNote.textContent = 'Mengunggah ' + items.length + ' berkas (' + fmt2(items.reduce((a, it) => a + it.sizeMB, 0)) + ' MB) ke server…';

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/predict', true);
    xhr.responseType = 'json';

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      setProgress(2 + (ev.loaded / ev.total) * 58, 'MENGUNGGAH BERKAS');
    };
    xhr.upload.onload = () => {
      setProgress(65, 'EKSTRAKSI SPEKTROGRAM & INFERENCE');
      loadingNote.textContent = 'Mengekstrak Log-Mel 80-bin + Delta + Delta-Delta (CMVN), lalu menjalankan inference SEResNet_2D pada tiap berkas…';
    };
    xhr.onerror = () => {
      loadingPanel.classList.add('hidden');
      uploadPanel.classList.remove('hidden');
      showAlert(['Gagal terhubung ke server. Periksa koneksi Anda lalu coba lagi.']);
    };
    xhr.onload = () => {
      const res = xhr.response;
      if (xhr.status !== 200 || !res || res.status !== 'success') {
        loadingPanel.classList.add('hidden');
        uploadPanel.classList.remove('hidden');
        const msg = (res && res.message) ? res.message : ('Server merespons dengan status ' + xhr.status + '.');
        showAlert([msg]);
        return;
      }
      setProgress(100, 'SELESAI');
      setTimeout(() => {
        loadingPanel.classList.add('hidden');
        lastSubmitItems = items;
        renderResults(res, items);
      }, 180);
    };
    xhr.send(fd);
  });

  /* ==========================================================================
     5. RENDER HASIL
     ========================================================================== */
  const sumTotal = $('#sumTotal');
  const sumBonafide = $('#sumBonafide');
  const sumSpoof = $('#sumSpoof');
  const fAll = $('#fAll');
  const fSpoof = $('#fSpoof');
  const fBonafide = $('#fBonafide');
  const filterBtns = $$('.filter-btn');
  let currentFilter = 'all';
  let lastResults = [];

  function applyFilter() {
    let shown = 0;
    $$('.res-card', resultsList).forEach((card) => {
      const v = card.dataset.verdict || 'error';
      const show = currentFilter === 'all' || v === currentFilter;
      card.hidden = !show;
      if (show) shown += 1;
    });
    emptyFilter.classList.toggle('hidden', shown > 0);
  }

  filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      currentFilter = btn.dataset.filter;
      filterBtns.forEach((b) => {
        const on = b === btn;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      applyFilter();
    });
  });

  function renderResults(res, items) {
    const results = res.results || [];
    const summary = res.summary || {};
    lastResults = results;

    sumTotal.textContent = String(summary.total_files != null ? summary.total_files : results.length);
    sumBonafide.textContent = String(summary.bonafide_count || 0);
    sumSpoof.textContent = String(summary.spoof_count || 0);

    let nAll = 0, nSpoof = 0, nBon = 0;
    resultsList.innerHTML = '';

    results.forEach((r, i) => {
      const item = items[i] || null;
      const isErr = r.status !== 'success';
      const verdict = isErr ? 'error' : (r.verdict_code === 'spoof' ? 'spoof' : 'bonafide');
      nAll += 1;
      if (verdict === 'spoof') nSpoof += 1;
      if (verdict === 'bonafide') nBon += 1;

      const card = document.createElement('article');
      card.className = 'res-card is-' + verdict;
      card.dataset.verdict = verdict;
      card.dataset.idx = String(i);

      const filename = r.filename || (item ? item.name : 'audio');
      const sizeMB = (r.size_mb != null) ? Number(r.size_mb) : (item ? item.sizeMB : 0);
      const duration = (r.duration_sec != null) ? Number(r.duration_sec) : (item ? item.duration : null);

      if (isErr) {
        card.innerHTML =
          '<header class="res-head">' +
            '<div class="res-id">' +
              '<div class="res-filename"><span class="res-idx mono">' + String(i + 1).padStart(2, '0') + '</span>' + esc(filename) + '</div>' +
              '<div class="res-filemeta mono"><span>' + fmt2(sizeMB) + ' MB</span>' + (duration ? '<span>' + fmt2(duration) + ' dtk</span>' : '') + '</div>' +
            '</div>' +
            '<span class="verdict-badge error">Gagal diproses</span>' +
          '</header>' +
          '<div class="error-body">' + esc(r.message || 'Berkas tidak dapat dianalisis.') + '</div>';
        resultsList.appendChild(card);
        return;
      }

      const spoofPct = Number(r.prob_spoof_pct);
      const bonPct = Number(r.prob_bonafide_pct);
      const certPct = Number(r.certainty_pct);
      const thrPct = Number(r.threshold_pct != null ? r.threshold_pct : THRESHOLD_PCT);
      const isSpoof = verdict === 'spoof';

      card.innerHTML =
        '<header class="res-head">' +
          '<div class="res-id">' +
            '<div class="res-filename"><span class="res-idx mono">' + String(i + 1).padStart(2, '0') + '</span>' + esc(filename) + '</div>' +
            '<div class="res-filemeta mono">' +
              '<span data-dur>' + (duration != null ? fmt2(duration) + ' dtk' : '—') + '</span>' +
              '<span>' + fmt2(sizeMB) + ' MB</span>' +
              '<span>' + esc((extOf(filename) || 'audio').toUpperCase()) + '</span>' +
            '</div>' +
          '</div>' +
          '<span class="verdict-badge ' + verdict + '">' + (isSpoof ? 'TERINDIKASI SUARA AI' : 'SUARA ASLI (MANUSIA)') + '</span>' +
        '</header>' +
        '<div class="res-body">' +
          '<div class="res-left">' +
            '<div class="wave-wrap">' +
              '<div class="wave-row">' +
                '<button type="button" class="play-btn" aria-label="Putar ' + esc(filename) + '">' +
                  '<svg class="ic-play" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><path d="M3 1.5v11l9-5.5z" fill="currentColor"/></svg>' +
                  '<svg class="ic-pause" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><rect x="2.5" y="1.5" width="3" height="11" fill="currentColor"/><rect x="8.5" y="1.5" width="3" height="11" fill="currentColor"/></svg>' +
                '</button>' +
                '<div class="wave-canvas-box"><canvas class="wave-canvas" aria-label="Waveform ' + esc(filename) + '"></canvas></div>' +
              '</div>' +
              '<div class="wave-time mono"><span data-cur>0,00</span><span data-tot>' + (duration != null ? fmt2(duration) + ' dtk' : '—') + '</span></div>' +
            '</div>' +
            '<div class="verdict-explain">' +
              '<div class="verdict-title">' + esc((isSpoof ? 'Terindikasi Suara AI' : 'Suara Asli (Manusia)')) + '</div>' +
              '<p class="verdict-summary">' + esc(isSpoof ? 'Pola suara ini menyerupai rekaman buatan AI/TTS. Skornya melewati ambang deteksi.' : 'Ciri suara manusia asli terdeteksi. Tidak ada jejak buatan AI yang signifikan.') + '</p>' +
            '</div>' +
          '</div>' +
          '<div class="res-right">' +
            '<div class="meter-label-row">' +
              '<span class="meter-label mono">AMBANG KEPUTUSAN</span>' +
              '<span class="meter-thr-label mono">BATAS ' + fmt2(thrPct) + '%</span>' +
            '</div>' +
            '<div class="meter" role="img" aria-label="Probabilitas spoof ' + fmt2(spoofPct) + ' persen, threshold ' + fmt2(thrPct) + ' persen">' +
              '<div class="meter-zone safe" style="width:' + thrPct.toFixed(2) + '%"></div>' +
              '<div class="meter-zone risk" style="left:' + thrPct.toFixed(2) + '%"></div>' +
              '<div class="meter-fill' + (isSpoof ? ' spoof' : '') + '"></div>' +
              '<div class="meter-marker" style="left:' + thrPct.toFixed(2) + '%"></div>' +
            '</div>' +
            '<div class="meter-ticks mono">' +
              '<span class="t-zero">0%</span>' +
              '<span class="t-thr" style="left:' + thrPct.toFixed(2) + '%">▲ ' + fmt2(thrPct) + '%</span>' +
              '<span class="t-hundred">100%</span>' +
            '</div>' +
            '<dl class="meter-stats">' +
              '<div class="stat-certain"><dt>Keyakinan</dt><dd>' + fmt2(certPct) + '%</dd></div>' +
              '<div class="stat-spoof"><dt>Peluang AI</dt><dd>' + fmt2(spoofPct) + '%</dd></div>' +
              '<div class="stat-bonafide"><dt>Peluang Asli</dt><dd>' + fmt2(bonPct) + '%</dd></div>' +
            '</dl>' +
          '</div>' +
        '</div>';

      resultsList.appendChild(card);

      // meter fill dianimasikan setelah frame pertama
      const fill = $('.meter-fill', card);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => { fill.style.width = Math.max(0, Math.min(100, spoofPct)).toFixed(2) + '%'; });
      });

      // player + waveform
      if (item) wirePlayer(card, item);
    });

    fAll.textContent = String(nAll);
    fSpoof.textContent = String(nSpoof);
    fBonafide.textContent = String(nBon);

    // reset filter ke "Semua"
    currentFilter = 'all';
    filterBtns.forEach((b) => {
      const on = b.dataset.filter === 'all';
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });

    lastReport = {
      generated_at: new Date().toISOString(),
      model: 'SEResNet_2D',
      threshold: parseFloat(THRESHOLD_PCT) / 100,
      threshold_pct: THRESHOLD_PCT,
      summary: {
        total_files: nAll,
        bonafide_count: nBon,
        spoof_count: nSpoof,
        error_count: summary.error_count || 0
      },
      results: results
    };

    resultsSection.classList.remove('hidden');
    applyFilter();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ==========================================================================
     6. WAVEFORM + PEMUTAR SINKRON
     ========================================================================== */
  function wirePlayer(card, item) {
    const playBtn = $('.play-btn', card);
    const canvas = $('.wave-canvas', card);
    const box = $('.wave-canvas-box', card);
    const curEl = $('[data-cur]', card);
    const totEl = $('[data-tot]', card);
    const probTotal = item.duration || 0;

    let buffer = null;
    let peaks = null;
    let peaksW = 0;
    let ctx = null;
    let src = null;
    let playing = false;
    let startCtxTime = 0;
    let offset = 0;
    let raf = 0;
    let duration = probTotal || 0;
    let accent = getComputedStyle(card).getPropertyValue('--accent') || '';
    accent = card.classList.contains('is-spoof') ? '#B91C1C' : '#0F766E';
    const baseColor = '#C9C6BB';
    const inkColor = '#9CA3AF';

    const player = {
      stop: function () {
        if (!playing) return;
        playing = false;
        cancelAnimationFrame(raf);
        if (src) { try { src.onended = null; src.stop(); } catch (e) { /* noop */ } src.disconnect(); src = null; }
        playBtn.classList.remove('is-playing');
      }
    };
    players.add(player);
    // lepas dari set saat kartu dibuang (reset / render ulang)
    const observer = new MutationObserver(() => {
      if (!document.body.contains(card)) { player.stop(); players.delete(player); observer.disconnect(); }
    });
    observer.observe(resultsList, { childList: true });

    function setDuration(d) {
      if (!isFinite(d) || d <= 0) return;
      duration = d;
      totEl.textContent = fmt2(d) + ' dtk';
      const metaDur = $('[data-dur]', card);
      if (metaDur) metaDur.textContent = fmt2(d) + ' dtk';
    }
    if (duration > 0) setDuration(duration);

    /* ---- gambar waveform ---- */
    function computePeaks(widthCss) {
      const w = Math.max(40, Math.floor(widthCss));
      const arr = new Float32Array(w);
      const chCount = buffer.numberOfChannels;
      const len = buffer.length;
      const step = len / w;
      for (let c = 0; c < chCount; c++) {
        const data = buffer.getChannelData(c);
        for (let x = 0; x < w; x++) {
          const s = Math.floor(x * step);
          const e = Math.min(len, Math.floor((x + 1) * step));
          let peak = 0;
          const stride = Math.max(1, Math.floor((e - s) / 200));
          for (let i = s; i < e; i += stride) {
            const v = Math.abs(data[i]);
            if (v > peak) peak = v;
          }
          if (peak > arr[x]) arr[x] = peak;
        }
      }
      // normalisasi ringan agar bentuk selalu terbaca
      let max = 0;
      for (let i = 0; i < w; i++) if (arr[i] > max) max = arr[i];
      if (max > 0) for (let i = 0; i < w; i++) arr[i] = arr[i] / Math.max(max, 0.02);
      return arr;
    }

    function draw(progress) {
      if (!peaks) return;
      const dpr = window.devicePixelRatio || 1;
      const wCss = box.clientWidth || 300;
      const hCss = box.clientHeight || 56;
      if (canvas.width !== Math.round(wCss * dpr) || canvas.height !== Math.round(hCss * dpr)) {
        canvas.width = Math.round(wCss * dpr);
        canvas.height = Math.round(hCss * dpr);
      }
      ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, wCss, hCss);

      const mid = hCss / 2;
      const maxAmp = hCss * 0.42;
      const n = peaks.length;
      const barStep = wCss / n;
      const barW = Math.max(1, barStep * 0.62);
      const px = (progress || 0) * wCss;

      // garis tengah tipis
      ctx.fillStyle = 'rgba(17,24,39,0.10)';
      ctx.fillRect(0, mid - 0.5, wCss, 1);

      for (let i = 0; i < n; i++) {
        const x = i * barStep;
        const h = Math.max(1, peaks[i] * maxAmp);
        ctx.fillStyle = (x < px) ? accent : baseColor;
        ctx.fillRect(x, mid - h, barW, h * 2);
      }

      // playhead
      if (progress > 0 && progress < 1) {
        ctx.fillStyle = '#111827';
        ctx.fillRect(Math.min(wCss - 1, px), 0, 1, hCss);
      }
    }

    function layout() {
      if (!buffer) return;
      const wCss = box.clientWidth || 300;
      if (Math.abs(wCss - peaksW) > 0.5 || !peaks) {
        peaks = computePeaks(wCss);
        peaksW = wCss;
      }
      draw(duration > 0 ? offset / duration : 0);
    }

    const ro = (typeof ResizeObserver !== 'undefined')
      ? new ResizeObserver(() => { layout(); })
      : null;
    if (ro) ro.observe(box);
    window.addEventListener('resize', layout);

    // placeholder sebelum buffer siap
    (function placeholder() {
      const dpr = window.devicePixelRatio || 1;
      const wCss = box.clientWidth || 300;
      const hCss = box.clientHeight || 56;
      canvas.width = Math.round(wCss * dpr);
      canvas.height = Math.round(hCss * dpr);
      const c = canvas.getContext('2d');
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.fillStyle = 'rgba(17,24,39,0.10)';
      c.fillRect(0, hCss / 2 - 0.5, wCss, 1);
      c.fillStyle = inkColor;
      c.font = '10px "JetBrains Mono", monospace';
      c.textAlign = 'center';
      c.fillText('membaca waveform…', wCss / 2, hCss / 2 - 6);
    })();

    /* ---- decode ---- */
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !item.file) {
      playBtn.disabled = true;
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const context = getCtx();
      if (!context) { playBtn.disabled = true; return; }
      const buf = reader.result;
      const onOk = (audioBuf) => {
        buffer = audioBuf;
        if (!duration) setDuration(audioBuf.duration);
        layout();
      };
      const onFail = () => {
        // fallback: pemutar native bila codec tidak bisa di-decode Web Audio
        playBtn.disabled = true;
        const wrap = $('.wave-wrap', card);
        const fallback = document.createElement('audio');
        fallback.controls = true;
        fallback.src = item.url;
        fallback.className = 'q-audio';
        fallback.style.width = '100%';
        fallback.style.height = '36px';
        fallback.style.marginTop = '8px';
        wrap.appendChild(fallback);
        const boxEl = $('.wave-canvas-box', card);
        boxEl.innerHTML = '<div class="wave-hint" style="display:flex;align-items:center;justify-content:center;height:100%">Waveform tidak tersedia untuk codec ini — gunakan pemutar di bawah.</div>';
      };
      try {
        const p = context.decodeAudioData(buf, onOk, onFail);
        if (p && typeof p.catch === 'function') p.catch(onFail);
      } catch (e) { onFail(); }
    };
    reader.onerror = () => { playBtn.disabled = true; };
    reader.readAsArrayBuffer(item.file);

    /* ---- playback ---- */
    function tick() {
      if (!playing || !ctx) return;
      const elapsed = ctx.currentTime - startCtxTime + offset;
      if (elapsed >= duration) {
        finish();
        return;
      }
      curEl.textContent = fmt2(elapsed);
      draw(duration > 0 ? elapsed / duration : 0);
      raf = requestAnimationFrame(tick);
    }

    function stopSource() {
      if (src) {
        try { src.onended = null; src.stop(); } catch (e) { /* noop */ }
        try { src.disconnect(); } catch (e) { /* noop */ }
        src = null;
      }
      cancelAnimationFrame(raf);
    }

    function finish() {
      stopSource();
      playing = false;
      offset = 0;
      playBtn.classList.remove('is-playing');
      playBtn.setAttribute('aria-label', 'Putar ' + item.name);
      curEl.textContent = '0,00';
      draw(0);
    }

    function playFrom(from) {
      ctx = getCtx();
      if (!ctx || !buffer) return;
      stopSource();
      src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      offset = Math.max(0, Math.min(from, duration - 0.02));
      startCtxTime = ctx.currentTime;
      src.onended = () => {
        if (playing && (ctx.currentTime - startCtxTime + offset) >= duration - 0.03) finish();
      };
      src.start(0, offset);
      playing = true;
      playBtn.classList.add('is-playing');
      playBtn.setAttribute('aria-label', 'Jeda ' + item.name);
      raf = requestAnimationFrame(tick);
    }

    function pause() {
      if (!playing || !ctx) return;
      offset = Math.min(duration, ctx.currentTime - startCtxTime + offset);
      stopSource();
      playing = false;
      playBtn.classList.remove('is-playing');
      playBtn.setAttribute('aria-label', 'Putar ' + item.name);
    }

    playBtn.addEventListener('click', () => {
      // hentikan pemutar lain agar suara tidak tumpang tindih
      players.forEach((other) => { if (other !== player) other.stop(); });
      $$('.q-audio').forEach((a) => a.pause());
      if (!buffer) return;
      if (playing) pause(); else playFrom(offset >= duration - 0.05 ? 0 : offset);
    });

    canvas.addEventListener('click', (ev) => {
      if (!buffer || !duration) return;
      const rect = canvas.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      const target = frac * duration;
      if (playing) {
        offset = target;
        playFrom(target);
      } else {
        offset = target;
        curEl.textContent = fmt2(target);
        draw(frac);
      }
    });
  }

  /* ==========================================================================
     7. UNDUH LAPORAN JSON & RESET
     ========================================================================== */
  $('#downloadReportBtn').addEventListener('click', () => {
    if (!lastReport) return;
    const blob = new Blob([JSON.stringify(lastReport, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = 'laporan-sea-spoof-' + stamp + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  });

  $('#resetBtn').addEventListener('click', () => {
    stopAllPlayers();
    clearQueue();
    lastReport = null;
    lastResults = [];
    lastSubmitItems = [];
    resultsList.innerHTML = '';
    resultsSection.classList.add('hidden');
    loadingPanel.classList.add('hidden');
    uploadPanel.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // hentikan audio saat halaman ditinggalkan
  window.addEventListener('pagehide', stopAllPlayers);
})();
