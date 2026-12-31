(() => {
  const DB_NAME = 'dailyglow_pwa_db';
  const STORE_PHOTOS = 'photos';
  const FORBIDDEN_RE = /[\\/:*?"<>|\x00-\x1F]/;

  let db = null;
  let allPhotos = [];
  let objectUrls = new Map();
  let activeViewerPhotoId = null;
  let activeModalPhotoId = null;
  let visibleMonth = new Date();
  visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth(), 1);

  let cameraStream = null;
  let facingMode = 'environment';
  let pendingBlob = null;

  // --- Utils ---
  const toIsoDate = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const parseIsoDate = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d);
  };

  const addDays = (d, delta) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta);

  const formatGermanDate = (iso) =>
    parseIsoDate(iso).toLocaleDateString('de-DE', { day: '2-digit', month: 'long', year: 'numeric' });

  const formatShortDate = (iso) =>
    parseIsoDate(iso).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });

  const showToast = (msg, isError = false) => {
    const toast = document.getElementById('toast');
    toast.textContent = msg;
    toast.classList.toggle('error', isError);
    toast.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toast.classList.add('hidden'), 3200);
  };

  // --- IndexedDB ---
  const openDb = () =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains(STORE_PHOTOS)) {
          const store = database.createObjectStore(STORE_PHOTOS, { keyPath: 'id', autoIncrement: true });
          store.createIndex('captureDate', 'captureDate', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

  const getAllPhotos = () =>
    new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PHOTOS, 'readonly');
      const req = tx.objectStore(STORE_PHOTOS).getAll();
      req.onsuccess = () => {
        const list = req.result || [];
        list.sort((a, b) => (b.captureDate.localeCompare(a.captureDate) || b.capturedAtMillis - a.capturedAtMillis || b.id - a.id));
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });

  const putPhotoRecord = (record) =>
    new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PHOTOS, 'readwrite');
      const req = record.id ? tx.objectStore(STORE_PHOTOS).put(record) : tx.objectStore(STORE_PHOTOS).add(record);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

  const deletePhotoRecord = (id) =>
    new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PHOTOS, 'readwrite');
      const req = tx.objectStore(STORE_PHOTOS).delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });

  const getPhotoUrl = (photo) => {
    if (!objectUrls.has(photo.id)) {
      objectUrls.set(photo.id, URL.createObjectURL(photo.blob));
    }
    return objectUrls.get(photo.id);
  };

  // --- Image Compression ---
  const compressToJpegBlob = (fileOrBlob) =>
    new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(fileOrBlob);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxSide = 2048;
        let { width, height } = img;
        if (width > maxSide || height > maxSide) {
          if (width >= height) {
            height = Math.round((height * maxSide) / width);
            width = maxSide;
          } else {
            width = Math.round((width * maxSide) / height);
            height = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob((out) => (out ? resolve(out) : reject(new Error('Bildkompression fehlgeschlagen'))), 'image/jpeg', 0.9);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Ungültige Bilddatei'));
      };
      img.src = url;
    });

  const generateUniqueName = (isoDate) => {
    const existing = new Set(allPhotos.map((p) => p.fileName.toLowerCase()));
    let candidate = `${isoDate}.jpg`;
    let idx = 2;
    while (existing.has(candidate.toLowerCase())) {
      candidate = `${isoDate}_${idx}.jpg`;
      idx++;
    }
    return candidate;
  };

  // --- Streak Calculation ---
  const calculateStats = () => {
    const today = new Date();
    const todayIso = toIsoDate(today);
    const validDates = new Set(allPhotos.map((p) => p.captureDate).filter((iso) => iso <= todayIso));

    let currentStreak = 0;
    let cursor = null;
    if (validDates.has(todayIso)) {
      cursor = today;
    } else {
      const yesterday = addDays(today, -1);
      if (validDates.has(toIsoDate(yesterday))) cursor = yesterday;
    }
    while (cursor && validDates.has(toIsoDate(cursor))) {
      currentStreak++;
      cursor = addDays(cursor, -1);
    }

    const sortedAsc = Array.from(validDates).sort();
    let longestStreak = sortedAsc.length ? 1 : 0;
    let run = 1;
    for (let i = 1; i < sortedAsc.length; i++) {
      const prev = parseIsoDate(sortedAsc[i - 1]);
      const expected = toIsoDate(addDays(prev, 1));
      if (sortedAsc[i] === expected) {
        run++;
        if (run > longestStreak) longestStreak = run;
      } else {
        run = 1;
      }
    }

    const todayPhotos = allPhotos.filter((p) => p.captureDate === todayIso);
    return { todayIso, validDates, currentStreak, longestStreak, todayPhotos };
  };

  // --- Render ---
  const renderAll = async () => {
    allPhotos = await getAllPhotos();
    const stats = calculateStats();

    const now = new Date();
    document.getElementById('today-label').textContent = now.toLocaleDateString('de-DE', {
      weekday: 'long',
      day: 'numeric',
      month: 'long'
    });

    const hasToday = stats.todayPhotos.length > 0;
    const badge = document.getElementById('today-badge');
    badge.textContent = hasToday ? `Heute erledigt (${stats.todayPhotos.length})` : 'Heute offen';
    badge.classList.toggle('done', hasToday);

    const heroCard = document.getElementById('hero-card');
    heroCard.classList.toggle('done', hasToday);

    document.getElementById('streak-count').textContent = stats.currentStreak;
    document.getElementById('streak-unit').textContent = stats.currentStreak === 1 ? 'Tag Streak' : 'Tage Streak';

    const ring = document.getElementById('ring-progress');
    const circumference = 427.25;
    const ratio = stats.currentStreak === 0 ? 0 : hasToday ? 1 : 0.72;
    ring.style.strokeDashoffset = String(circumference * (1 - ratio));
    ring.style.stroke = hasToday ? 'url(#doneGrad)' : 'url(#glowGrad)';

    document.getElementById('btn-take-photo-label').textContent = hasToday
      ? 'Weiteres Foto für heute aufnehmen'
      : 'Heutiges Foto aufnehmen';

    document.getElementById('stat-longest').textContent = `${stats.longestStreak} Tage`;
    document.getElementById('stat-total').textContent = String(allPhotos.length);

    // 7-day strip
    const strip = document.getElementById('seven-day-strip');
    strip.innerHTML = '';
    for (let offset = -6; offset <= 0; offset++) {
      const d = addDays(now, offset);
      const iso = toIsoDate(d);
      const done = stats.validDates.has(iso);
      const label = d.toLocaleDateString('de-DE', { weekday: 'short' }).slice(0, 2);
      const pill = document.createElement('div');
      pill.className = `day-pill${done ? ' done' : ''}${offset === 0 ? ' today' : ''}`;
      pill.innerHTML = `<span>${label}</span><div class="day-dot">${done ? '✓' : ''}</div>`;
      strip.appendChild(pill);
    }

    // Today's thumbs
    const previewStrip = document.getElementById('today-photos-preview');
    previewStrip.innerHTML = '';
    previewStrip.classList.toggle('hidden', !hasToday);
    stats.todayPhotos.forEach((p) => {
      const img = document.createElement('img');
      img.className = 'today-thumb';
      img.src = getPhotoUrl(p);
      img.alt = p.fileName;
      img.addEventListener('click', () => openViewer(p.id));
      previewStrip.appendChild(img);
    });

    // Gallery
    document.getElementById('gallery-subtitle').textContent = `${allPhotos.length} gespeicherte Erinnerung(en) • chronologisch`;
    document.getElementById('gallery-empty').classList.toggle('hidden', allPhotos.length > 0);
    const grid = document.getElementById('gallery-grid');
    grid.innerHTML = '';
    allPhotos.forEach((photo) => {
      const card = document.createElement('div');
      card.className = 'gallery-card';
      card.innerHTML = `
        <img src="${getPhotoUrl(photo)}" alt="${photo.fileName}" loading="lazy" />
        <div class="gallery-card-meta">
          <span class="gallery-card-date">${formatShortDate(photo.captureDate)}</span>
          <span class="gallery-card-name"></span>
        </div>
        <button class="card-menu-btn" aria-label="Optionen">&#8942;</button>
      `;
      card.querySelector('.gallery-card-name').textContent = photo.fileName;
      card.addEventListener('click', () => openViewer(photo.id));
      card.querySelector('.card-menu-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        openOptionsSheet(photo.id);
      });
      grid.appendChild(card);
    });

    // Progress
    document.getElementById('prog-current').textContent = `${stats.currentStreak} Tage`;
    document.getElementById('prog-longest').textContent = `${stats.longestStreak} Tage`;
    let thirtyCount = 0;
    for (let i = 0; i < 30; i++) {
      if (stats.validDates.has(toIsoDate(addDays(now, -i)))) thirtyCount++;
    }
    document.getElementById('prog-consistency-sub').textContent = `${thirtyCount} von 30 Tagen aktiv • ${stats.validDates.size} Tage gesamt`;
    document.getElementById('prog-consistency-pct').textContent = `${Math.round((thirtyCount / 30) * 100)}%`;

    renderCalendar(stats.validDates, stats.todayIso);
  };

  const renderCalendar = (validDates, todayIso) => {
    const label = visibleMonth.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
    document.getElementById('cal-month-label').textContent = label.charAt(0).toUpperCase() + label.slice(1);
    const grid = document.getElementById('cal-grid');
    grid.innerHTML = '';

    const firstDay = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth(), 1);
    const offset = (firstDay.getDay() + 6) % 7;
    const daysInMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 1, 0).getDate();

    for (let i = 0; i < offset; i++) {
      const sp = document.createElement('div');
      sp.className = 'cal-cell empty';
      grid.appendChild(sp);
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth(), day);
      const iso = toIsoDate(d);
      const cell = document.createElement('div');
      cell.className = 'cal-cell';
      if (validDates.has(iso)) cell.classList.add('active');
      if (iso === todayIso) cell.classList.add('today');
      cell.textContent = String(day);
      grid.appendChild(cell);
    }
  };

  // --- Navigation ---
  const switchTab = (tab) => {
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
    document.getElementById(`screen-${tab}`).classList.add('active');
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  };

  // --- Camera ---
  const stopCameraStream = () => {
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
    }
  };

  const startCameraStream = async () => {
    stopCameraStream();
    const video = document.getElementById('camera-video');
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facingMode }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      });
      video.srcObject = cameraStream;
      video.classList.toggle('mirrored', facingMode === 'user');
      await video.play();
    } catch (err) {
      stopCameraStream();
      document.getElementById('camera-overlay').classList.add('hidden');
      showToast('Live-Kamera blockiert – öffne stattdessen Systemkamera/Mediathek.', true);
      document.getElementById('file-picker-input').click();
    }
  };

  const openCamera = () => {
    pendingBlob = null;
    document.getElementById('camera-live-wrap').classList.remove('hidden');
    document.getElementById('camera-preview-wrap').classList.add('hidden');
    document.getElementById('camera-overlay').classList.remove('hidden');
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      startCameraStream();
    } else {
      document.getElementById('camera-overlay').classList.add('hidden');
      document.getElementById('file-picker-input').click();
    }
  };

  const closeCamera = () => {
    stopCameraStream();
    pendingBlob = null;
    document.getElementById('camera-overlay').classList.add('hidden');
  };

  // --- Viewer + Pinch/DoubleTap Zoom ---
  let vScale = 1, vX = 0, vY = 0, chromeVisible = true;
  const viewerImg = document.getElementById('viewer-img');

  const applyViewerTransform = (smooth = false) => {
    viewerImg.style.transition = smooth ? 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)' : 'none';
    viewerImg.style.transform = `translate(${vX}px, ${vY}px) scale(${vScale})`;
  };

  const openViewer = (photoId) => {
    const photo = allPhotos.find((p) => p.id === photoId);
    if (!photo) return;
    activeViewerPhotoId = photo.id;
    vScale = 1; vX = 0; vY = 0; chromeVisible = true;
    applyViewerTransform(false);
    viewerImg.src = getPhotoUrl(photo);
    document.getElementById('viewer-date').textContent = formatGermanDate(photo.captureDate);
    document.getElementById('viewer-name').textContent = photo.fileName;
    document.getElementById('viewer-topbar').style.opacity = '1';
    document.getElementById('viewer-bottombar').style.opacity = '1';
    document.getElementById('viewer-overlay').classList.remove('hidden');
  };

  const closeViewer = () => {
    activeViewerPhotoId = null;
    document.getElementById('viewer-overlay').classList.add('hidden');
  };

  const setupViewerGestures = () => {
    const stage = document.getElementById('viewer-stage');
    let lastTap = 0;
    let startDist = 0, startScale = 1;
    let panStart = null, startOffset = { x: 0, y: 0 };

    stage.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        startDist = Math.hypot(dx, dy);
        startScale = vScale;
      } else if (e.touches.length === 1) {
        panStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        startOffset = { x: vX, y: vY };
      }
    }, { passive: true });

    stage.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && startDist > 0) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        vScale = Math.max(1, Math.min(4.5, startScale * (dist / startDist)));
        if (vScale <= 1.02) { vX = 0; vY = 0; }
        applyViewerTransform(false);
      } else if (e.touches.length === 1 && panStart && vScale > 1.05) {
        vX = startOffset.x + (e.touches[0].clientX - panStart.x);
        vY = startOffset.y + (e.touches[0].clientY - panStart.y);
        applyViewerTransform(false);
      }
    }, { passive: true });

    stage.addEventListener('touchend', (e) => {
      if (e.touches.length === 0 && e.changedTouches.length === 1 && panStart) {
        const moved = Math.hypot(e.changedTouches[0].clientX - panStart.x, e.changedTouches[0].clientY - panStart.y);
        if (moved < 10) {
          const now = Date.now();
          if (now - lastTap < 280) {
            vScale = vScale > 1.2 ? 1 : 2.5;
            vX = 0; vY = 0;
            applyViewerTransform(true);
          } else {
            chromeVisible = !chromeVisible;
            document.getElementById('viewer-topbar').style.opacity = chromeVisible ? '1' : '0';
            document.getElementById('viewer-bottombar').style.opacity = chromeVisible ? '1' : '0';
          }
          lastTap = now;
        }
        panStart = null;
      }
    });
  };

  // --- Modals (Options, Rename, Delete) ---
  const openOptionsSheet = (photoId) => {
    const p = allPhotos.find((x) => x.id === photoId);
    if (!p) return;
    activeModalPhotoId = p.id;
    document.getElementById('sheet-title').textContent = p.fileName;
    document.getElementById('sheet-subtitle').textContent = `Aufgenommen am ${formatGermanDate(p.captureDate)}`;
    document.getElementById('options-sheet-backdrop').classList.remove('hidden');
  };

  const closeOptionsSheet = () => {
    document.getElementById('options-sheet-backdrop').classList.add('hidden');
  };

  const validateRename = (raw, photo) => {
    const ext = photo.fileName.includes('.') ? photo.fileName.slice(photo.fileName.lastIndexOf('.')).toLowerCase() : '.jpg';
    let base = raw.trim();
    if (base.toLowerCase().endsWith(ext)) base = base.slice(0, -ext.length).trim();
    if (!base) return { ok: false, msg: 'Der Dateiname darf nicht leer sein.' };
    if (base === '.' || base === '..' || base.includes('..')) return { ok: false, msg: 'Ungültiger Name.' };
    if (FORBIDDEN_RE.test(base)) return { ok: false, msg: 'Ungültige Zeichen nicht erlaubt.' };
    const finalName = `${base}${ext}`;
    const clash = allPhotos.some((x) => x.id !== photo.id && x.fileName.toLowerCase() === finalName.toLowerCase());
    if (clash) return { ok: false, msg: `Name "${finalName}" existiert bereits.` };
    return { ok: true, finalName };
  };

  const openRenameDialog = () => {
    const photo = allPhotos.find((x) => x.id === activeModalPhotoId);
    if (!photo) return;
    closeOptionsSheet();
    const ext = photo.fileName.includes('.') ? photo.fileName.slice(photo.fileName.lastIndexOf('.')).toLowerCase() : '.jpg';
    const base = photo.fileName.slice(0, photo.fileName.length - ext.length);
    const input = document.getElementById('rename-input');
    const hint = document.getElementById('rename-hint');
    const confirmBtn = document.getElementById('rename-confirm');

    document.getElementById('rename-ext').textContent = ext;
    input.value = base;

    const refresh = () => {
      const res = validateRename(input.value, photo);
      hint.textContent = res.ok ? `Neuer Name: ${res.finalName}` : res.msg;
      hint.classList.toggle('error', !res.ok);
      confirmBtn.disabled = !res.ok;
    };
    input.oninput = refresh;
    refresh();

    document.getElementById('rename-modal-backdrop').classList.remove('hidden');
    setTimeout(() => input.focus(), 60);
  };

  // --- Backup Export / Import ---
  const blobToDataUrl = (blob) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });

  const exportBackup = async () => {
    if (!allPhotos.length) return showToast('Keine Fotos zum Sichern vorhanden.', true);
    showToast('Erstelle Backup…');
    const items = [];
    for (const p of allPhotos) {
      items.push({
        fileName: p.fileName,
        captureDate: p.captureDate,
        capturedAtMillis: p.capturedAtMillis,
        dataUrl: await blobToDataUrl(p.blob)
      });
    }
    const payload = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), photos: items });
    const file = new Blob([payload], { type: 'application/json' });
    const fileName = `DailyGlow-Backup-${toIsoDate(new Date())}.json`;

    if (navigator.canShare && navigator.share) {
      const shareFile = new File([file], fileName, { type: 'application/json' });
      if (navigator.canShare({ files: [shareFile] })) {
        try {
          await navigator.share({ files: [shareFile], title: 'DailyGlow Backup' });
          showToast('Backup geteilt / gesichert.');
          return;
        } catch (_) {}
      }
    }

    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Backup heruntergeladen.');
  };

  const importBackupFile = async (file) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || !Array.isArray(parsed.photos)) throw new Error('Ungültige Backup-Datei.');
      const existingNames = new Set(allPhotos.map((p) => p.fileName.toLowerCase()));
      let imported = 0;
      for (const item of parsed.photos) {
        if (!item.dataUrl || !item.captureDate) continue;
        const resp = await fetch(item.dataUrl);
        const blob = await resp.blob();
        let name = item.fileName || generateUniqueName(item.captureDate);
        if (existingNames.has(name.toLowerCase())) {
          name = generateUniqueName(item.captureDate);
        }
        await putPhotoRecord({
          fileName: name,
          captureDate: item.captureDate,
          capturedAtMillis: item.capturedAtMillis || Date.now(),
          blob
        });
        existingNames.add(name.toLowerCase());
        imported++;
      }
      await renderAll();
      showToast(`${imported} Foto(s) aus Backup wiederhergestellt.`);
    } catch (e) {
      showToast(e.message || 'Backup konnte nicht gelesen werden.', true);
    }
  };

  // --- Init ---
  const init = async () => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    db = await openDb();

    // Persistent storage request (iOS grants silently on Home Screen apps)
    const badge = document.getElementById('persist-badge');
    if (navigator.storage && navigator.storage.persist) {
      try {
        const granted = await navigator.storage.persist();
        badge.textContent = granted ? 'Speicherschutz: Aktiv' : 'Standard-Speicher';
        badge.classList.toggle('ok', granted);
      } catch (_) {
        badge.textContent = 'Standard-Speicher';
      }
    } else {
      badge.textContent = 'Standard-Speicher';
    }

    // Install hint for non-standalone iOS users
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    if (!isStandalone && !localStorage.getItem('dg_hide_install_hint')) {
      document.getElementById('install-hint').classList.remove('hidden');
    }
    document.getElementById('dismiss-install-hint').addEventListener('click', () => {
      localStorage.setItem('dg_hide_install_hint', '1');
      document.getElementById('install-hint').classList.add('hidden');
    });

    // Tabs & shortcuts
    document.querySelectorAll('.nav-btn').forEach((btn) =>
      btn.addEventListener('click', () => switchTab(btn.dataset.tab))
    );
    document.getElementById('tile-record').addEventListener('click', () => switchTab('progress'));
    document.getElementById('tile-total').addEventListener('click', () => switchTab('gallery'));

    document.getElementById('btn-take-photo').addEventListener('click', openCamera);
    document.getElementById('btn-empty-capture').addEventListener('click', openCamera);
    document.getElementById('btn-pick-library').addEventListener('click', () => document.getElementById('file-picker-input').click());

    // Multi-file picker (allows adding multiple photos at once!)
    document.getElementById('file-picker-input').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (!files.length) return;
      const todayIso = toIsoDate(new Date());
      let added = 0;
      for (const f of files) {
        try {
          const blob = await compressToJpegBlob(f);
          const name = generateUniqueName(todayIso);
          await putPhotoRecord({ fileName: name, captureDate: todayIso, capturedAtMillis: Date.now(), blob });
          await renderAll();
          added++;
        } catch (_) {}
      }
      if (added > 0) showToast(`${added} Foto(s) für heute gespeichert.`);
    });

    // Live camera buttons
    document.getElementById('cam-close').addEventListener('click', closeCamera);
    document.getElementById('cam-flip').addEventListener('click', () => {
      facingMode = facingMode === 'environment' ? 'user' : 'environment';
      startCameraStream();
    });
    document.getElementById('cam-fallback-btn').addEventListener('click', () => {
      closeCamera();
      document.getElementById('file-picker-input').click();
    });
    document.getElementById('cam-shutter').addEventListener('click', async () => {
      const video = document.getElementById('camera-video');
      if (!video.videoWidth) return;
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (facingMode === 'user') {
        ctx.translate(canvas.width, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(video, 0, 0);
      canvas.toBlob(async (rawBlob) => {
        if (!rawBlob) return;
        pendingBlob = await compressToJpegBlob(rawBlob);
        stopCameraStream();
        document.getElementById('camera-preview-img').src = URL.createObjectURL(pendingBlob);
        document.getElementById('camera-live-wrap').classList.add('hidden');
        document.getElementById('camera-preview-wrap').classList.remove('hidden');
      }, 'image/jpeg', 0.92);
    });
    document.getElementById('cam-retake').addEventListener('click', () => {
      pendingBlob = null;
      document.getElementById('camera-preview-wrap').classList.add('hidden');
      document.getElementById('camera-live-wrap').classList.remove('hidden');
      startCameraStream();
    });
    document.getElementById('cam-save').addEventListener('click', async () => {
      if (!pendingBlob) return;
      const todayIso = toIsoDate(new Date());
      const name = generateUniqueName(todayIso);
      await putPhotoRecord({ fileName: name, captureDate: todayIso, capturedAtMillis: Date.now(), blob: pendingBlob });
      closeCamera();
      await renderAll();
      showToast('Foto gespeichert!');
    });

    // Viewer
    setupViewerGestures();
    document.getElementById('viewer-back').addEventListener('click', closeViewer);
    document.getElementById('viewer-menu').addEventListener('click', () => {
      if (activeViewerPhotoId != null) openOptionsSheet(activeViewerPhotoId);
    });

    // Options sheet
    document.getElementById('options-sheet-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'options-sheet-backdrop') closeOptionsSheet();
    });
    document.getElementById('opt-cancel').addEventListener('click', closeOptionsSheet);
    document.getElementById('opt-rename').addEventListener('click', openRenameDialog);
    document.getElementById('opt-delete').addEventListener('click', () => {
      closeOptionsSheet();
      document.getElementById('delete-modal-backdrop').classList.remove('hidden');
    });
    document.getElementById('opt-share').addEventListener('click', async () => {
      const photo = allPhotos.find((x) => x.id === activeModalPhotoId);
      closeOptionsSheet();
      if (!photo) return;
      const file = new File([photo.blob], photo.fileName, { type: 'image/jpeg' });
      if (navigator.canShare && navigator.share && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: photo.fileName });
          return;
        } catch (_) {}
      }
      const a = document.createElement('a');
      a.href = getPhotoUrl(photo);
      a.download = photo.fileName;
      a.click();
    });

    // Rename modal
    document.getElementById('rename-cancel').addEventListener('click', () =>
      document.getElementById('rename-modal-backdrop').classList.add('hidden')
    );
    document.getElementById('rename-confirm').addEventListener('click', async () => {
      const photo = allPhotos.find((x) => x.id === activeModalPhotoId);
      if (!photo) return;
      const res = validateRename(document.getElementById('rename-input').value, photo);
      if (!res.ok) return;
      photo.fileName = res.finalName;
      await putPhotoRecord(photo);
      document.getElementById('rename-modal-backdrop').classList.add('hidden');
      if (activeViewerPhotoId === photo.id) {
        document.getElementById('viewer-name').textContent = photo.fileName;
      }
      await renderAll();
      showToast(`Umbenannt in "${photo.fileName}".`);
    });

    // Delete modal
    document.getElementById('delete-cancel').addEventListener('click', () =>
      document.getElementById('delete-modal-backdrop').classList.add('hidden')
    );
    document.getElementById('delete-confirm').addEventListener('click', async () => {
      const id = activeModalPhotoId;
      document.getElementById('delete-modal-backdrop').classList.add('hidden');
      if (id == null) return;
      await deletePhotoRecord(id);
      if (objectUrls.has(id)) {
        URL.revokeObjectURL(objectUrls.get(id));
        objectUrls.delete(id);
      }
      if (activeViewerPhotoId === id) closeViewer();
      await renderAll();
      showToast('Foto dauerhaft gelöscht.');
    });

    // Calendar & Backup
    document.getElementById('cal-prev').addEventListener('click', () => {
      visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() - 1, 1);
      renderCalendar(calculateStats().validDates, toIsoDate(new Date()));
    });
    document.getElementById('cal-next').addEventListener('click', () => {
      visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 1, 1);
      renderCalendar(calculateStats().validDates, toIsoDate(new Date()));
    });
    document.getElementById('btn-export-backup').addEventListener('click', exportBackup);
    document.getElementById('btn-import-backup').addEventListener('click', () =>
      document.getElementById('backup-import-input').click()
    );
    document.getElementById('backup-import-input').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) importBackupFile(file);
    });

    await renderAll();
  };

  init();
})();
