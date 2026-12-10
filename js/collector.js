
import {
  startTracking,
  startSimulation,
  stopTracking,
  onTrackingChange,
  trackingState,
  trackingScheduleId,
  savedTrackingId,
} from "./tracking.js";

import {
  sb,
  $,
  esc,
  fmtDate,
  fmtTime,
  fmtDateTime,
  todayManila,
  toast,
  requireRole,
  shell,
  router,
  openModal,
  closeModal,
  notify,
  uploadPhoto,
} from "./common.js";

const { user, profile } = await requireRole(["collector"]);

shell({
  title: "Collector",
  profile,
  tabs: [
    ["tasks", "My tasks"],
    ["done", "History"],
    ["map", "Purok map"],
  ],
});

let mapCleanup = () => {};

function formatStep(step) {
  if (!step?.maneuver) return "";

  const m = step.maneuver;
  const mod = m.modifier ? ` ${m.modifier}` : "";

  const type =
    m.type === "depart"
      ? "Head"
      : m.type === "arrive"
        ? "Arrive at destination"
        : m.type.replace(/_/g, " ");

  const road = step.name ? ` onto ${step.name}` : "";

  const dist =
    step.distance >= 1000
      ? ` (${(step.distance / 1000).toFixed(1)} km)`
      : step.distance >= 10
        ? ` (${Math.round(step.distance)} m)`
        : "";

  const text = m.type === "arrive" ? type : `${type}${mod}${road}`;

  return text.charAt(0).toUpperCase() + text.slice(1) + dist;
}

async function loadMap() {
  mapCleanup();

  $("#view-map").innerHTML = `
    <h1>Purok map</h1>
    <div id="routeBanner" class="card track" hidden></div>
    <div class="card">
      <div class="filters">
        <select id="purokJump" aria-label="Guide to purok">
          <option value="">Select a purok to guide…</option>
        </select>
        <button class="btn s" type="button" id="showAllPuroks">Show all</button>
        <button class="btn s" type="button" id="locateMeBtn">📍 My location</button>
        <span class="legend"><i style="background:#2563eb"></i>Active / assigned</span>
        <span class="legend"><i style="background:#097b1c"></i>Other puroks</span>
      </div>
      <div id="collectormap" class="map" style="height: 540px"></div>
      <p class="muted">
        Puroks without saved center coordinates will not appear.
      </p>
    </div>
  `;

  const [{ data: zones, error }, tasks] = await Promise.all([
    sb
      .from("collection_zones")
      .select("id, zone_name, description, center_lat, center_lng, radius_m"),
    fetchTasks().catch(() => []),
  ]);

  if (error) {
    $("#view-map").insertAdjacentHTML(
      "beforeend",
      `<div class="flash err">${esc(error.message)}</div>`,
    );
    return;
  }

  const activeTask = tasks.find(
    (t) =>
      t.collection_schedules?.status === "in_progress" &&
      t.collection_schedules.started_by === user.id,
  );

  const activeSched = activeTask?.collection_schedules ?? null;

  if (
    activeSched &&
    !trackingState().on &&
    savedTrackingId() === activeSched.id
  ) {
    startTracking(activeSched.id);
  }

  const assignedZoneIds = new Set(
    tasks
      .filter(isOpen)
      .map(
        (t) =>
          t.collection_schedules?.zone_id ||
          t.missed_pickup_reports?.zone_id,
      )
      .filter(Boolean),
  );

  const locatedZones = (zones || [])
    .filter((z) => z.center_lat != null && z.center_lng != null)
    .sort((a, b) =>
      a.zone_name.localeCompare(b.zone_name, undefined, { numeric: true }),
    );

  const map = L.map("collectormap").setView([8.949, 125.5786], 14);

  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(map);

  const points = [];
  const layerByZone = new Map();
  const jumpSelect = $("#purokJump");
  const banner = $("#routeBanner");

  let targetId = activeSched?.zone_id ?? "";
  let myPos = null;
  let myMarker = null;
  let routeBorder = null;
  let routeLine = null;
  let lastRoutedPos = null;
  let lastRoutedZoneId = null;
  let routeSeq = 0;
  let watchId = null;
  let fittedInitialRoute = false;

  const clearRouteLines = () => {
    routeBorder?.remove();
    routeLine?.remove();
    routeBorder = null;
    routeLine = null;
  };

  const renderBanner = (entry, infoText = "") => {
    if (!entry) {
      banner.hidden = true;
      banner.innerHTML = "";
      return;
    }

    const [lat, lng] = entry.center;
    const isCurrentRoute = activeSched?.zone_id === entry.zone.id;

    banner.hidden = false;
    banner.classList.toggle("on", isCurrentRoute);

    banner.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px">
        <div>
          <b>🧭 Guide to ${esc(entry.zone.zone_name)}</b>
          ${isCurrentRoute ? ' <span class="pill in_progress">Active route</span>' : ""}
          ${entry.zone.description ? `<div class="muted">${esc(entry.zone.description)}</div>` : ""}
          <div id="routeMetrics" class="muted">${esc(infoText || "Getting your GPS location for route directions…")}</div>
        </div>
        <div class="actions">
          <a class="btn s" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving">Open in Google Maps</a>
        </div>
      </div>
    `;
  };

  const drawFallbackLine = (entry) => {
    clearRouteLines();

    if (!myPos || !entry) return;

    routeLine = L.polyline([myPos, entry.center], {
      color: "#2563eb",
      weight: 4,
      dashArray: "8 8",
    }).addTo(map);

    const meters = Math.round(map.distance(myPos, entry.center));

    const dist =
      meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${meters} m`;

    const mEl = $("#routeMetrics");

    if (mEl) mEl.textContent = `Straight-line distance: ~${dist}`;
  };

  const updateRouteGuide = async (forceFit = false) => {
    const entry = layerByZone.get(targetId);

    if (!entry) {
      clearRouteLines();
      renderBanner(null);
      return;
    }

    if (!banner.innerHTML || lastRoutedZoneId !== entry.zone.id) {
      renderBanner(entry);
    }

    if (!myPos) return;

    const moved =
      !lastRoutedPos || map.distance(myPos, lastRoutedPos) > 30;

    if (!moved && lastRoutedZoneId === entry.zone.id && routeLine) return;

    lastRoutedPos = myPos;
    lastRoutedZoneId = entry.zone.id;

    const seq = ++routeSeq;

    try {
      const [fromLat, fromLng] = myPos;
      const [toLat, toLng] = entry.center;

      const url = `https://router.project-osrm.org/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson&steps=true`;

      const res = await fetch(url);

      if (!res.ok) throw new Error("Routing unavailable");

      const json = await res.json();

      if (seq !== routeSeq) return;

      const route = json.routes?.[0];

      if (!route?.geometry?.coordinates?.length) {
        throw new Error("No route found");
      }

      const latlngs = route.geometry.coordinates.map(([lng, lat]) => [
        lat,
        lng,
      ]);

      clearRouteLines();

      routeBorder = L.polyline(latlngs, {
        color: "#1e3a8a",
        weight: 8,
        opacity: 0.85,
      }).addTo(map);

      routeLine = L.polyline(latlngs, {
        color: "#3b82f6",
        weight: 5,
        opacity: 0.95,
      }).addTo(map);

      const km =
        route.distance >= 1000
          ? `${(route.distance / 1000).toFixed(2)} km`
          : `${Math.round(route.distance)} m`;

      const mins = Math.max(1, Math.round(route.duration / 60));

      const steps = route.legs?.[0]?.steps ?? [];

      const nextStep =
        formatStep(steps[1]) || formatStep(steps[0]) || "";

      const summary = `${km} · ~${mins} min${nextStep ? ` · Next: ${nextStep}` : ""}`;

      const mEl = $("#routeMetrics");

      if (mEl) mEl.textContent = summary;

      if (forceFit || !fittedInitialRoute) {
        fittedInitialRoute = true;
        map.fitBounds(routeLine.getBounds(), {
          padding: [50, 50],
          maxZoom: 17,
        });
      }
    } catch {
      if (seq !== routeSeq) return;

      drawFallbackLine(entry);

      if (forceFit || !fittedInitialRoute) {
        fittedInitialRoute = true;
        map.fitBounds([myPos, entry.center], {
          padding: [50, 50],
          maxZoom: 16,
        });
      }
    }
  };

  const setMyPosition = (lat, lng, forceFit = false) => {
    myPos = [lat, lng];

    if (myMarker) {
      myMarker.setLatLng(myPos);
    } else {
      myMarker = L.circleMarker(myPos, {
        radius: 8,
        color: "#ffffff",
        weight: 2.5,
        fillColor: "#2563eb",
        fillOpacity: 1,
      })
        .addTo(map)
        .bindPopup("<b>Your location</b>");
    }

    updateRouteGuide(forceFit);
  };

  locatedZones.forEach((z) => {
    const lat = Number(z.center_lat);
    const lng = Number(z.center_lng);
    const radius = Number(z.radius_m) || 100;

    const isActive = activeSched?.zone_id === z.id;
    const isAssigned = isActive || assignedZoneIds.has(z.id);

    const stroke = isAssigned ? "#2563eb" : "#097b1c";
    const fill = isAssigned ? "#3b82f6" : "#0db241";

    const circle = L.circle([lat, lng], {
      radius,
      color: stroke,
      fillColor: fill,
      fillOpacity: isActive ? 0.28 : isAssigned ? 0.2 : 0.14,
      weight: isActive ? 3.5 : isAssigned ? 2.5 : 2,
    })
      .addTo(map)
      .bindTooltip(esc(z.zone_name), {
        permanent: true,
        direction: "center",
      })
      .bindPopup(
        `<b>${esc(z.zone_name)}</b>${isActive ? ' <span class="pill in_progress">Active route</span>' : isAssigned ? ' <span class="pill assigned">Assigned</span>' : ""}` +
          (z.description ? `<br>${esc(z.description)}` : "") +
          `<br><span class="muted">Coverage radius: ${radius} m</span>` +
          `<br><a target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving">Get directions (Google Maps)</a>`,
      );

    L.circleMarker([lat, lng], {
      radius: 4,
      color: "#ffffff",
      weight: 1.5,
      fillColor: stroke,
      fillOpacity: 1,
      interactive: false,
    }).addTo(map);

    circle.on("click", () => {
      targetId = z.id;
      jumpSelect.value = z.id;
      updateRouteGuide(true);
    });

    layerByZone.set(z.id, {
      zone: z,
      circle,
      center: [lat, lng],
    });

    points.push([lat, lng]);

    const opt = document.createElement("option");
    opt.value = z.id;

    opt.textContent = isActive
      ? `${z.zone_name} (Active route)`
      : isAssigned
        ? `${z.zone_name} (Assigned)`
        : z.zone_name;

    jumpSelect.appendChild(opt);
  });

  if (targetId && layerByZone.has(targetId)) {
    jumpSelect.value = targetId;

    const entry = layerByZone.get(targetId);

    map.setView(entry.center, 15);
    entry.circle.openPopup();
    renderBanner(entry);
  } else if (points.length) {
    map.fitBounds(points, {
      padding: [30, 30],
      maxZoom: 16,
    });
  } else {
    $("#view-map").insertAdjacentHTML(
      "beforeend",
      `<p class="muted">No purok center coordinates have been saved yet. Ask an official to set them in the Puroks section.</p>`,
    );
  }

  const startLocalWatch = () => {
    if (watchId !== null || !("geolocation" in navigator)) return;

    watchId = navigator.geolocation.watchPosition(
      (pos) => setMyPosition(pos.coords.latitude, pos.coords.longitude),
      () => {},
      {
        enableHighAccuracy: true,
        maximumAge: 5000,
        timeout: 15000,
      },
    );
  };

  const st = trackingState();

  if (st.lat != null && st.lng != null) {
    setMyPosition(st.lat, st.lng, true);
  } else if (!st.on && targetId && layerByZone.has(targetId)) {
    startLocalWatch();
  }

  const unsubTracking = onTrackingChange((next) => {
    if (location.hash !== "#map") return mapCleanup();

    if (next.lat != null && next.lng != null) {
      setMyPosition(next.lat, next.lng);
    }
  });

  mapCleanup = () => {
    unsubTracking();

    if (watchId !== null) navigator.geolocation.clearWatch(watchId);

    watchId = null;
  };

  jumpSelect.onchange = () => {
    targetId = jumpSelect.value;

    const entry = layerByZone.get(targetId);

    if (!entry) {
      clearRouteLines();
      renderBanner(null);

      if (points.length) {
        map.fitBounds(points, {
          padding: [30, 30],
          maxZoom: 16,
        });
      }

      return;
    }

    map.flyTo(entry.center, 16, { duration: 0.6 });
    entry.circle.openPopup();

    if (!myPos) startLocalWatch();

    updateRouteGuide(true);
  };

  $("#showAllPuroks").onclick = () => {
    targetId = "";
    jumpSelect.value = "";

    clearRouteLines();
    renderBanner(null);

    if (points.length) {
      map.fitBounds(points, {
        padding: [30, 30],
        maxZoom: 16,
      });
    }
  };

  $("#locateMeBtn").onclick = () => {
    if (!("geolocation" in navigator)) {
      return toast("Geolocation is not supported by this browser.", "err");
    }

    const btn = $("#locateMeBtn");

    btn.disabled = true;
    btn.textContent = "Locating…";

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        btn.disabled = false;
        btn.textContent = "📍 My location";

        setMyPosition(pos.coords.latitude, pos.coords.longitude, true);

        if (!targetId) map.flyTo(myPos, 16, { duration: 0.6 });

        myMarker?.openPopup();
      },
      (err) => {
        btn.disabled = false;
        btn.textContent = "📍 My location";

        toast(err.message || "Could not get your location.", "err");
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
      },
    );
  };

  setTimeout(() => map.invalidateSize(), 100);
}

async function fetchTasks() {
  const { data, error } = await sb
    .from("collection_assignments")
    .select(
      `*, collection_schedules(id, zone_id, status, started_at, started_by, collection_date, collection_time, waste_type, collection_zones(zone_name)),
             missed_pickup_reports(id, report_no, title, description, latitude, longitude, collection_zones(zone_name))`,
    )
    .eq("collector_id", user.id)
    .order("assigned_at", { ascending: false });

  if (error) throw error;

  return data || [];
}

let activeRoute = null;

const DEMO = new URLSearchParams(location.search).has("demo");

// ---- live-location banner (shown while a route is in progress) ----

function renderTrackBar() {
  const el = $("#trackBar");

  if (!el) return;

  if (!activeRoute) {
    el.innerHTML = "";
    return;
  }

  const st = trackingState();

  el.innerHTML = st.on
    ? `<div class="card track on"><b>📍 Sharing your live location with the barangay office</b>${st.demo ? ' <span class="pill missed">DEMO route</span>' : ""}
       <div class="muted">${st.last ? `Last sent ${st.last.toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit", second: "2-digit" })}${st.accuracy ? ` · accuracy ±${Math.round(st.accuracy)} m` : ""}` : "Waiting for GPS…"} · Keep this page open.</div>
       ${st.error ? `<div class="flash err">${esc(st.error)}</div>` : ""}
       <div class="actions" style="margin-top:6px">
         <a href="#map" class="btn s">🧭 View route guide</a>
         <button class="btn s" id="stopShare" style="background:#6b7280">Stop sharing</button>
       </div>
       </div>`
    : `<div class="card track"><b>Location sharing is OFF</b> for this route.${st.error ? `<div class="flash err">${esc(st.error)}</div>` : ""}
       <div class="actions" style="margin-top:6px">
         <a href="#map" class="btn s">🧭 View route guide</a>
         <button class="btn s" id="startShare">Share live location</button>
         ${DEMO ? '<button class="btn s" id="simShare" style="background:#7c3aed">Demo: simulate movement</button>' : ""}
       </div>
       </div>`;

  $("#stopShare") &&
    ($("#stopShare").onclick = () => {
      stopTracking();
      renderTrackBar();
    });

  $("#startShare") &&
    ($("#startShare").onclick = () => {
      startTracking(activeRoute.id);
      renderTrackBar();
    });

  $("#simShare") &&
    ($("#simShare").onclick = async () => {
      const { data: z } = await sb
        .from("collection_zones")
        .select("center_lat, center_lng")
        .eq("id", activeRoute.zone_id)
        .single();

      if (z?.center_lat == null) {
        return toast("Set this zone’s center first (Official > Zones).", "err");
      }

      startSimulation(activeRoute.id, +z.center_lat, +z.center_lng);
      renderTrackBar();
    });
}

onTrackingChange(renderTrackBar);

const OUT = {
  scheduled: "Scheduled",
  in_progress: "Collection in progress",
  completed: "Collected",
  delayed: "Delayed",
  missed: "Missed",
  cancelled: "Cancelled",
};

const label = (t) =>
  t.collection_schedules
    ? `<b>Scheduled collection</b> — ${esc(t.collection_schedules.collection_zones?.zone_name)}
       <div class="muted">${fmtDate(t.collection_schedules.collection_date)} at ${fmtTime(t.collection_schedules.collection_time)} · ${esc(t.collection_schedules.waste_type)}</div>
       <span class="pill ${t.collection_schedules.status}">${OUT[t.collection_schedules.status]}</span>`
    : `<b>Missed pickup ${esc(t.missed_pickup_reports?.report_no)}</b> — ${esc(t.missed_pickup_reports?.collection_zones?.zone_name)}
       <div>${esc(t.missed_pickup_reports?.title)}</div>
       <div class="muted">${esc(t.missed_pickup_reports?.description)}</div>
       <span class="pill ${t.status}">${t.status.replace("_", " ")}</span>`;

const isOpen = (t) =>
  t.collection_schedules
    ? ["scheduled", "in_progress", "delayed"].includes(
        t.collection_schedules.status,
      )
    : t.status !== "completed";

async function loadTasks() {
  const { data: proposalZones, error: zonesError } = await sb
    .from("collection_zones")
    .select("id, zone_name")
    .order("zone_name");

  if (zonesError) throw zonesError;

  const tasks = (await fetchTasks())
    .filter(isOpen)
    .sort((a, b) =>
      (a.collection_schedules?.collection_date ?? "0").localeCompare(
        b.collection_schedules?.collection_date ?? "0",
      ),
    );

  // Build assigned task cards.
  const taskCards = tasks.length
    ? tasks
        .map((t) => {
          const s = t.collection_schedules;
          const r = t.missed_pickup_reports;
          const due = s && s.collection_date <= todayManila();

          return `<div class="card task">
            <div>
              ${label(t)}
              ${
                r?.latitude != null && r?.longitude != null
                  ? `<div><a target="_blank" rel="noopener" href="https://www.openstreetmap.org/?mlat=${r.latitude}&mlon=${r.longitude}#map=18/${r.latitude}/${r.longitude}">Open location in map</a></div>`
                  : ""
              }
            </div>

            <div class="actions">
              ${
                s
                  ? (s.collection_date === todayManila() &&
                    ["scheduled", "delayed"].includes(s.status)
                      ? `<button class="btn s go" data-start-route="${s.id}">▶ Start collection</button>`
                      : "") +
                    (due
                      ? `<button class="btn s" data-rec="${s.id}">${s.status === "scheduled" ? "Record outcome" : "Finish / update outcome"}</button>`
                      : '<span class="muted">Not due yet</span>') +
                    (s.started_at
                      ? `<div class="muted">Started ${fmtDateTime(s.started_at)}</div>`
                      : "")
                  : `${t.status === "assigned" ? `<button class="btn s" data-start="${t.id}">Start follow-up</button>` : ""}
                     <button class="btn s" data-done="${t.id}">Mark resolved</button>`
              }
            </div>
          </div>`;
        })
        .join("")
    : '<div class="card muted">No pending tasks.</div>';

  // Left column: proposal form.
  // Right column: assigned tasks.
  $("#view-tasks").innerHTML = `
    <h1>My Tasks</h1>
    <div id="trackBar"></div>

    <div style="
      display: grid;
      grid-template-columns: minmax(280px, 0.9fr) minmax(320px, 1.1fr);
      gap: 22px;
      align-items: start;
    ">

      <!-- LEFT: PROPOSE A PICKUP SCHEDULE -->
      <section>
        <div class="card task" style="
          padding: 22px;
          border-top: 4px solid #16834a;
          margin-bottom: 0;
        ">
          <div style="
            display: flex;
            align-items: center;
            gap: 12px;
            margin-bottom: 18px;
          ">
            <div style="
              background: #e4f5eb;
              color: #16834a;
              width: 45px;
              height: 45px;
              border-radius: 12px;
              display: flex;
              align-items: center;
              justify-content: center;
              font-size: 23px;
              flex-shrink: 0;
            ">📅</div>

            <div>
              <h2 style="margin: 0;">Propose a Pickup Schedule</h2>
              <small class="muted">New collection schedule request</small>
            </div>
          </div>

          <div class="stack">

            <label style="display: block;">
              <span style="font-weight: 600;">📆 Collection Date</span>
              <input
                type="date"
                id="proposedCollectionDate"
                min="${todayManila()}"
                required
                style="width: 100%; box-sizing: border-box; margin-top: 7px;"
              >
              <small class="muted">
                You can only select today or a future date.
              </small>
            </label>

            <label style="display: block;">
              <span style="font-weight: 600;">🕒 Collection Time</span>
              <input
                type="time"
                id="proposedCollectionTime"
                required
                style="width: 100%; box-sizing: border-box; margin-top: 7px;"
              >
            </label>

            <label style="display: block;">
              <span style="font-weight: 600;">📍 Barangay Zone / Purok</span>
              <select
                id="proposedCollectionZone"
                required
                style="width: 100%; box-sizing: border-box; margin-top: 7px;"
              >
                <option value="">Select Purok</option>
                ${(proposalZones || [])
                  .map(
                    (z) =>
                      `<option value="${z.id}">${esc(z.zone_name)}</option>`,
                  )
                  .join("")}
              </select>
            </label>

            <label style="display: block;">
              <span style="font-weight: 600;">♻️ Waste Type</span>
              <select
                id="proposedWasteType"
                required
                style="width: 100%; box-sizing: border-box; margin-top: 7px;"
              >
                <option value="General waste">General waste</option>
                <option value="Biodegradable">Biodegradable</option>
                <option value="Recyclables">Recyclables</option>
                <option value="Hazardous">Hazardous</option>
              </select>
            </label>

            <button
              class="btn"
              type="button"
              id="submitProposedSchedule"
              style="
                width: 100%;
                background: #16834a;
                margin-top: 8px;
                padding: 12px;
                font-weight: 600;
              "
            >
              📤 Submit Schedule
            </button>
          </div>

          <div style="
            background: #f0f7ff;
            border: 1px solid #c9e1fa;
            border-radius: 10px;
            padding: 12px;
            margin-top: 18px;
          ">
            <div style="font-weight: 600; color: #2563a6;">
              ℹ️ Important Reminder
            </div>
            <small style="color: #475569;">
              Your proposed pickup schedule must be reviewed and
              confirmed by a barangay official before it becomes
              an official collection schedule.
            </small>
          </div>
        </div>
      </section>

      <!-- RIGHT: ASSIGNED TASKS -->
      <section>
        <h2 style="margin-top: 0;">My Assigned Tasks</h2>
        ${taskCards}
      </section>

    </div>

    <style>
      @media (max-width: 760px) {
        #view-tasks > div[style*="grid-template-columns"] {
          grid-template-columns: 1fr !important;
        }
      }
    </style>
  `;

  // Keep the date restriction updated using the current Manila date.
  $("#proposedCollectionDate").min = todayManila();

  activeRoute =
    tasks.find(
      (t) =>
        t.collection_schedules?.status === "in_progress" &&
        t.collection_schedules.started_by === user.id,
    )?.collection_schedules ?? null;

  if (
    activeRoute &&
    !trackingState().on &&
    savedTrackingId() === activeRoute.id
  ) {
    startTracking(activeRoute.id);
  }

  if (!activeRoute && trackingState().on) stopTracking();

  renderTrackBar();

  // Submit a proposed collection schedule for Official/Admin review.
  $("#submitProposedSchedule").onclick = async () => {
    const btn = $("#submitProposedSchedule");

    const collectionDate = $("#proposedCollectionDate").value;
    const collectionTime = $("#proposedCollectionTime").value;
    const zoneId = $("#proposedCollectionZone").value;
    const wasteType = $("#proposedWasteType").value;

    if (!collectionDate || !collectionTime || !zoneId || !wasteType) {
      return toast("Please complete all schedule fields.", "err");
    }

    // Validate against the current Manila date at submission time.
    const minimumDate = todayManila();

    if (collectionDate < minimumDate) {
      $("#proposedCollectionDate").min = minimumDate;

      return toast(
        "Past dates are not allowed. Please select today or a future date.",
        "err",
      );
    }

    btn.disabled = true;
    btn.textContent = "Submitting…";

    try {
      const { error } = await sb
        .from("schedule_proposals")
        .insert({
          collector_id: user.id,
          zone_id: zoneId,
          collection_date: collectionDate,
          collection_time: collectionTime,
          waste_type: wasteType,
        });

      if (error) throw error;

      toast("Schedule proposal submitted for official review.");

      $("#proposedCollectionDate").value = "";
      $("#proposedCollectionDate").min = todayManila();
      $("#proposedCollectionTime").value = "";
      $("#proposedCollectionZone").value = "";
      $("#proposedWasteType").selectedIndex = 0;
    } catch (err) {
      toast(
        err.message || "Could not submit schedule proposal.",
        "err",
      );
    } finally {
      btn.disabled = false;
      btn.textContent = "📤 Submit Schedule";
    }
  };

  $("#view-tasks")
    .querySelectorAll("[data-start]")
    .forEach((b) => {
      b.onclick = async () => {
        const { error } = await sb.rpc("update_assignment", {
          p_assignment: b.dataset.start,
          p_status: "in_progress",
        });

        if (error) return toast(error.message, "err");

        toast("Follow-up started.");
        go();
      };
    });

  $("#view-tasks")
    .querySelectorAll("[data-done]")
    .forEach((b) => {
      b.onclick = () =>
        reportDone(tasks.find((t) => t.id === b.dataset.done));
    });

  $("#view-tasks")
    .querySelectorAll("[data-start-route]")
    .forEach((b) => {
      b.onclick = () =>
        startDialog(
          tasks.find(
            (t) => t.collection_schedules?.id === b.dataset.startRoute,
          ),
        );
    });

  $("#view-tasks")
    .querySelectorAll("[data-rec]")
    .forEach((b) => {
      b.onclick = () =>
        recordDialog(
          tasks.find((t) => t.collection_schedules?.id === b.dataset.rec),
        );
    });
}

// ---- START COLLECTION: marks the route as started, then SMS-notifies residents
async function startDialog(t) {
  const s = t.collection_schedules;
  const zone = s.collection_zones?.zone_name;

  const { data: cov } = await sb.rpc("zone_sms_coverage", {
    p_zone: s.zone_id,
  });

  const c = cov?.[0] ?? {
    total: 0,
    reachable: 0,
    missing: 0,
  };

  openModal(`<h2>Start collection — ${esc(zone)}</h2>
    <p>This marks your route as <b>started</b> and sends an SMS to the residents of <b>${esc(zone)}</b>:</p>
    <div class="note">${c.reachable} of ${c.total} registered resident(s) have a valid mobile number and will be notified${c.missing ? `. ${c.missing} resident(s) have no valid number and will not get the SMS` : ""}.</div>
    <p class="muted">“EcoTrack: Garbage collection in ${esc(zone)} has started. Please bring your garbage out for pickup.”</p>
    <label class="check"><input type="checkbox" id="shareLoc" checked> Share my live location with the barangay office while this route is in progress (only officials can see it; sharing stops when you finish).</label>
    <div class="actions">
      <button class="btn" id="goStart">Start and notify residents</button>
      <button class="btn s" id="goCancel" style="background:#6b7280">Cancel</button>
    </div>`);

  $("#goCancel").onclick = closeModal;

  $("#goStart").onclick = async (e) => {
    const share = $("#shareLoc").checked;

    e.target.disabled = true;
    e.target.textContent = "Starting…";

    const { error } = await sb.rpc("start_collection", {
      p_schedule: s.id,
    });

    if (error) {
      toast(error.message, "err");
      return closeModal();
    }

    if (share) startTracking(s.id);

    const out = await notify("collection_started", {
      schedule_id: s.id,
    });

    closeModal();

    if (location.hash === "#map") go();
    else location.hash = "#map";

    if (!out || out.error) {
      return toast(
        "Collection started, but the SMS request failed: " +
          (out?.error || "no response"),
        "err",
      );
    }

    if (out.skipped) {
      return toast("Collection started. SMS not sent: " + out.skipped);
    }

    const r = out.results;

    toast(
      `Collection started. ${r.sent + r.queued} resident(s) notified${r.failed ? `, ${r.failed} failed` : ""}${r.no_phone ? `, ${r.no_phone} without a valid number` : ""}.`,
      r.failed ? "err" : "ok",
    );
  };
}

const nowLocal = () =>
  new Date(Date.now() - new Date().getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);

// ---- record the actual outcome of a scheduled collection
function recordDialog(t) {
  openModal(`<h2>Record collection outcome</h2>
    <div>${label(t)}</div>
    <form id="rf" class="stack">
      <label>
        Outcome
        <select name="status" id="st">
          <option value="completed">Completed</option>
          <option value="delayed">Delayed</option>
          <option value="missed">Missed</option>
        </select>
      </label>

      <label id="whyL" hidden>
        Reason (required)
        <input name="reason" maxlength="200" placeholder="e.g. truck breakdown, road flooded">
      </label>

      <label id="whenL">
        Actual completion time
        <input type="datetime-local" name="when" value="${nowLocal()}" max="${nowLocal()}">
      </label>

      <label>
        Notes
        <textarea name="notes" rows="3" maxlength="500"></textarea>
      </label>

      <label>
        Photo evidence (optional)
        <input type="file" name="photo" accept="image/jpeg,image/png,image/webp">
      </label>

      <button class="btn" type="submit">Save outcome</button>
    </form>`);

  const sync = () => {
    const v = $("#st").value;
    $("#whyL").hidden = v === "completed";
    $("#whenL").hidden = v !== "completed";
  };

  $("#st").onchange = sync;
  sync();

  $("#rf").onsubmit = async (e) => {
    e.preventDefault();

    const f = new FormData(e.target);
    const status = f.get("status");

    let path = null;

    if (status !== "completed" && !f.get("reason").trim()) {
      return toast("Please enter a reason.", "err");
    }

    try {
      path = await uploadPhoto(
        user.id,
        f.get("photo")?.size ? f.get("photo") : null,
      );

      const { error } = await sb.rpc("record_collection", {
        p_schedule: t.collection_schedules.id,
        p_status: status,
        p_reason: f.get("reason")?.trim() || null,
        p_notes: f.get("notes").trim() || null,
        p_photo: path,
        p_completed_at:
          status === "completed" && f.get("when")
            ? new Date(f.get("when")).toISOString()
            : null,
      });

      if (error) throw error;

      if (trackingScheduleId() === t.collection_schedules.id) {
        stopTracking();
      }

      toast("Outcome recorded.");
      closeModal();
      go();
    } catch (err) {
      if (path) {
        await sb.storage.from("report-photos").remove([path]);
      }

      toast(err.message || "Could not save", "err");
    }
  };
}

// ---- follow-up task for a resident's missed-pickup report
function reportDone(t) {
  openModal(`<h2>Resolve follow-up</h2>
    <div>${label(t)}</div>
    <form id="cf" class="stack">
      <label>
        Note
        <textarea name="notes" rows="3" maxlength="500" placeholder="What was done?"></textarea>
      </label>

      <label>
        Photo (optional)
        <input type="file" name="photo" accept="image/jpeg,image/png,image/webp">
      </label>

      <button class="btn" type="submit">Mark resolved</button>
    </form>`);

  $("#cf").onsubmit = async (e) => {
    e.preventDefault();

    const f = new FormData(e.target);
    let path = null;

    try {
      path = await uploadPhoto(
        user.id,
        f.get("photo")?.size ? f.get("photo") : null,
      );

      const { error } = await sb.rpc("update_assignment", {
        p_assignment: t.id,
        p_status: "completed",
        p_notes: f.get("notes").trim() || null,
        p_photo: path,
      });

      if (error) throw error;

      notify("report_resolved", {
        report_id: t.missed_pickup_reports.id,
      });

      toast("Report resolved.");
      closeModal();
      go();
    } catch (err) {
      if (path) {
        await sb.storage.from("report-photos").remove([path]);
      }

      toast(err.message || "Could not save", "err");
    }
  };
}

async function loadDone() {
  const tasks = (await fetchTasks()).filter((t) => !isOpen(t));

  $("#view-done").innerHTML =
    `<h1>History</h1>
     <div class="card">
       ${tasks.map((t) => `<div class="row">${label(t)}</div>`).join("") ||
         '<span class="muted">Nothing recorded yet.</span>'}
     </div>`;
}

const go = router(
  {
    tasks: loadTasks,
    done: loadDone,
    map: loadMap,
  },
  "tasks",
);

sb.channel("my-tasks")
  .on(
    "postgres_changes",
    {
      event: "INSERT",
      schema: "public",
      table: "collection_assignments",
      filter: `collector_id=eq.${user.id}`,
    },
    () => {
      toast("You have a new assignment.");

      if (location.hash !== "#done") go();
    },
  )
  .subscribe();

  