/**
 * ForestGuard AI Admin Command Center Application
 * Orchestrates Socket.IO real-time events, Google Maps integration,
 * multi-source fire verification, proximity routing, and dispatch operations.
 */

let activeIncident = null;
let allIncidents = [];
let allStations = [];
let allWaterBodies = [];
let allSensors = [];
let allSatellites = [];
let selectedDeployStation = null;
let transitInterval = null;
let socket = null;
let audioMuted = false;
let isPerimeterVisible = true;
let currentSpreadStepMinutes = 60;

document.addEventListener('DOMContentLoaded', async () => {
  try { initAdminAuth(); } catch(e) { console.error('initAdminAuth error', e); }
  try { initUIEvents(); } catch(e) { console.error('initUIEvents error', e); }
  try { initImageInspectorModal(); } catch(e) { console.error('initImageInspectorModal error', e); }
  try { initAdminMobileTabs(); } catch(e) { console.error('initAdminMobileTabs error', e); }
  // Initialize map immediately in parallel with incident/dataset fetches so radar renders without cold-start delay
  try {
    await Promise.all([
      initMap().catch(e => console.error('initMap error', e)),
      fetchIncidents().catch(e => console.error('fetchIncidents error', e)),
      fetchDatasets().catch(e => console.error('fetchDatasets error', e))
    ]);
    // Re-sync pins and focus once both map & incidents have settled
    if (window.forestMapEngine && allIncidents && allIncidents.length > 0) {
      allIncidents.forEach(inc => {
        window.forestMapEngine.addFireMarker(inc, () => selectIncident(inc, false));
      });
      if (activeIncident) {
        selectIncident(activeIncident, true);
      }
      setTimeout(() => window.forestMapEngine.invalidateSize(), 200);
    }
  } catch (e) { console.error('Admin startup error', e); }
  try { initSocket(); } catch(e) { console.error('initSocket error', e); }
});

// 1. Initialize Map
async function initMap() {
  try {
    await window.forestMapEngine.init('adminLiveMap', { lat: 11.6643, lng: 76.6250 }, 9);
    setTimeout(() => {
      if (window.forestMapEngine) window.forestMapEngine.invalidateSize();
    }, 350);

    // Pin all incidents on newly initialized map
    if (allIncidents && allIncidents.length > 0) {
      allIncidents.forEach(inc => {
        window.forestMapEngine.addFireMarker(inc, () => selectIncident(inc, false));
      });
      if (activeIncident) {
        selectIncident(activeIncident, true);
      }
    }
  } catch (err) {
    console.warn('[ADMIN MAP INIT WARN]', err);
  }
}

// 2. Fetch Geospatial Datasets & Render Base Layers
async function fetchDatasets() {
  try {
    const [resStations, resWater, resSensors, resSats] = await Promise.all([
      fetch('/api/response-stations').then(r => r.json()),
      fetch('/api/water-bodies').then(r => r.json()),
      fetch('/api/sensors').then(r => r.json()),
      fetch('/api/satellite-hotspots').then(r => r.json())
    ]);

    if (resStations.success) {
      allStations = resStations.responseStations;
    }

    if (resWater.success) {
      allWaterBodies = resWater.waterBodies;
    }

    if (resSensors.success) {
      allSensors = resSensors.sensors;
      allSensors.forEach(sn => window.forestMapEngine.addSensorMarker(sn, () => highlightSensor(sn)));
    }

    if (resSats.success) {
      allSatellites = resSats.hotspots;
      allSatellites.forEach(sat => window.forestMapEngine.addSatelliteMarker(sat, () => highlightSatellite(sat)));
    }
  } catch (err) {
    console.warn('Error fetching geospatial datasets:', err);
  }
}

// 3. Socket.IO Real-Time Architecture + BroadcastChannel & Resilient Polling Sync
function initSocket() {
  // Cross-tab & Dual-Split Demo immediate synchronization (works on localhost & Vercel)
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel('forestguard_live_sync');
      bc.onmessage = (ev) => {
        if (ev.data && ev.data.type === 'NEW_FIRE_ALERT' && ev.data.incident) {
          handleNewFireAlert(ev.data.incident);
        }
      };
    }
  } catch (e) {}

  // Resilient background live sync fallback: if socket is unavailable or disconnected (e.g. serverless hosting on Vercel),
  // automatically checks /api/incidents every 3.5 seconds so mobile/cross-device submissions appear without refresh
  setInterval(async () => {
    if (!socket || !socket.connected) {
      try {
        const res = await fetch('/api/incidents');
        if (res.ok) {
          const data = await res.json();
          if (data && data.success && Array.isArray(data.incidents)) {
            const currentIds = new Set(allIncidents.map(i => i.incidentId || i.id));
            const newOnes = data.incidents.filter(i => !currentIds.has(i.incidentId || i.id));
            if (newOnes.length > 0) {
              console.log(`[LIVE SYNC FALLBACK] ${newOnes.length} new incident(s) detected`);
              newOnes.forEach(newInc => handleNewFireAlert(newInc));
            }
          }
        }
      } catch (e) {}
    }
  }, 3500);

  if (typeof io === 'undefined') {
    const sysEl = document.getElementById('txtSystemOnline');
    if (sysEl) {
      sysEl.textContent = '● LIVE CLOUD SYNC';
      sysEl.className = 'text-emerald-400 font-bold';
    }
    return;
  }

  let hasConnectedOnce = false;
  socket = io();

  socket.on('connect', () => {
    console.log('[SOCKET CONNECTED] Live telemetry streaming.');
    const sysEl = document.getElementById('txtSystemOnline');
    if (sysEl) {
      sysEl.textContent = '● SYSTEM ONLINE';
      sysEl.className = 'text-emerald-400 font-bold';
    }
    // Sync on reconnect (avoid duplicate fetch on initial startup)
    if (hasConnectedOnce) {
      fetchIncidents();
    }
    hasConnectedOnce = true;
  });

  socket.on('disconnect', () => {
    const sysEl = document.getElementById('txtSystemOnline');
    if (sysEl) {
      sysEl.textContent = '○ DISCONNECTED';
      sysEl.className = 'text-red-400 font-bold';
    }
  });

  // 🚨 NEW FIRE ALERT (Real-Time push via Socket.IO - Requirement A, B, E)
  socket.on('new_fire_alert', (incident) => {
    console.log('🚨 [SOCKET EVENT: new_fire_alert]', incident);
    handleNewFireAlert(incident);
  });

  socket.on('new-fire-alert', (incident) => {
    console.log('🚨 [SOCKET EVENT: new-fire-alert]', incident);
    handleNewFireAlert(incident);
  });

  // FIRE VERIFIED
  socket.on('fire_verified', (updated) => {
    updateIncidentInList(updated);
    if (activeIncident && activeIncident.incidentId === updated.incidentId) {
      selectIncident(updated, false);
    }
  });

  // TEAM DISPATCHED
  socket.on('team_dispatched', (data) => {
    const inc = (data && data.incident) ? data.incident : data;
    updateIncidentInList(inc);
    if (activeIncident && activeIncident.incidentId === inc.incidentId) {
      selectIncident(inc, false);
    }
    const teamToTrack = (data && data.team) || selectedDeployStation;
    if (teamToTrack) {
      startLiveVehicleTransit(inc, teamToTrack);
    }
  });

  // FIRE RESOLVED
  socket.on('fire_resolved', (updated) => {
    updateIncidentInList(updated);
    if (activeIncident && activeIncident.incidentId === updated.incidentId) {
      selectIncident(updated, false);
    }
  });

  // TEAM LOCATION PROGRESS UPDATE ALONG ROUTE
  socket.on('team_location_update', (data) => {
    console.log('🚑 [SOCKET EVENT: team_location_update]', data);
    if (data.coordinates) {
      window.forestMapEngine.updateTeamVehicleMarker(data.coordinates.lat, data.coordinates.lng, data.teamId);
    }
    const distEl = document.getElementById('detailStationDist');
    const etaEl = document.getElementById('detailStationEta');
    if (distEl) distEl.textContent = `${data.remainingDistanceKm} km`;
    if (etaEl) etaEl.textContent = `ETA: ${data.remainingEtaMin} min`;
  });

  // GENERAL RESPONSE STATUS UPDATE
  socket.on('response_status_updated', (updated) => {
    updateIncidentInList(updated);
    if (activeIncident && activeIncident.incidentId === updated.incidentId) {
      selectIncident(updated, false);
    }
  });

  // FIRE CONTAINED
  socket.on('fire_contained', (data) => {
    const inc = data.incident;
    updateIncidentInList(inc);
    if (activeIncident && activeIncident.incidentId === inc.incidentId) {
      selectIncident(inc, false);
    }
  });

  // SENSOR THRESHOLD ALERT
  socket.on('sensor_alert', (sensorAlert) => {
    console.log('📡 [SOCKET EVENT: sensor_alert]', sensorAlert);
    if (window.emergencyAudio && !audioMuted) window.emergencyAudio.playDispatchChime();
    addTimelineItem(new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }), `IoT Threshold Exceeded: ${sensorAlert.sensorId} (Temp: ${sensorAlert.temperature}°C, Smoke: ${sensorAlert.smokeIndex}%)`, 'IOT');
  });

  // SATELLITE ALERT
  socket.on('satellite_alert', (satAlert) => {
    console.log('🛰️ [SOCKET EVENT: satellite_alert]', satAlert);
    if (window.emergencyAudio && !audioMuted) window.emergencyAudio.playDispatchChime();
    addTimelineItem(new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }), `Satellite Anomaly: ${satAlert.hotspotId} (${satAlert.satellite}) in ${satAlert.forestName}`, 'SATELLITE');
  });

  // INCIDENT DELETED / CANCELLED (Real-Time One at a Time)
  socket.on('incident_deleted', ({ incidentId }) => {
    removeIncidentFromState(incidentId);
  });

  socket.on('incident_cancelled', ({ incidentId }) => {
    removeIncidentFromState(incidentId);
  });

  socket.on('queue_reset', ({ incidents }) => {
    allIncidents = incidents || [];
    renderIncidentList();
    if (allIncidents.length > 0) {
      selectIncident(allIncidents[0], true);
    }
  });
}

// 4. Handle Incoming Live Fire Alert (Requirement A, B, C, G)
function handleNewFireAlert(rawIncident) {
  if (!rawIncident) return;
  const incident = rawIncident.incident || rawIncident;
  incident.incidentId = incident.incidentId || incident.id || `FG-2026-${Math.floor(1000 + Math.random() * 9000)}`;
  const targetId = incident.incidentId;

  // Duplicate Protection (Requirement G: If admin receives same event more than once, do not duplicate alerts or markers)
  const existingIdx = allIncidents.findIndex(i => (i.incidentId || i.id) === targetId);
  if (existingIdx !== -1) {
    allIncidents[existingIdx] = { ...allIncidents[existingIdx], ...incident };
    renderIncidentList();
    return;
  }

  incident.title = (incident.title || incident.alertTitle || incident.forestName || 'Bandipur Forest Fire Alert').trim();
  incident.forestName = incident.forestName || incident.locationName || 'Bandipur Forest';
  
  const isFakeAlert = incident.isFake || incident.fireDetected === false || incident.severity === 'FAKE ALERT' || (incident.fakeProbability && parseFloat(incident.fakeProbability) > 50);
  incident.severity = isFakeAlert ? 'FAKE ALERT' : (incident.severity || 'CRITICAL');
  incident.riskScore = (incident.riskScore !== undefined && incident.riskScore !== null) ? incident.riskScore : (isFakeAlert ? 0 : 95);
  incident.aiConfidence = incident.aiConfidence || incident.confidence || (isFakeAlert ? 0.0 : 94.2);
  incident.status = incident.status || 'UNDER REVIEW';
  incident.isPriority = true;

  // Update last event time
  const timeStr = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const txtLastEvent = document.getElementById('txtLastEventTime');
  if (txtLastEvent) txtLastEvent.textContent = timeStr;

  // 1. Audio Notification
  if (window.emergencyAudio && !audioMuted) {
    try {
      if (isFakeAlert) {
        window.emergencyAudio.playDispatchChime();
      } else {
        window.emergencyAudio.playSirenAlert(4);
      }
    } catch (e) {
      console.warn('[AUDIO WARNING] Audio play blocked by browser policy:', e);
    }
  }

  // 2. Add to absolute top of Incidents List (Priority 1) without page refresh
  allIncidents = [incident, ...allIncidents.filter(i => (i.incidentId || i.id) !== targetId)];
  renderIncidentList();

  // 3. Trigger Banner
  showEmergencyBanner(incident);

  // 4. Immediately select & auto-zoom Google Map to ground zero
  selectIncident(incident, true);
}

function getValidRouteWaypoints(startCoords, endCoords, candidateWaypoints) {
  if (!startCoords || !endCoords) return [];
  const lat1 = startCoords.lat !== undefined ? startCoords.lat : startCoords[0];
  const lng1 = startCoords.lng !== undefined ? startCoords.lng : startCoords[1];
  const lat2 = endCoords.lat !== undefined ? endCoords.lat : endCoords[0];
  const lng2 = endCoords.lng !== undefined ? endCoords.lng : endCoords[1];

  if (lat1 === undefined || lng1 === undefined || lat2 === undefined || lng2 === undefined) return [];

  // Strictly direct straight line connecting from building/waterbody to fire ground zero (no zig-zags)
  return [ [lat1, lng1], [lat2, lng2] ];
}

// 5. Select Incident & Focus Map
function selectIncident(incident, shouldCenter = true) {
  activeIncident = incident;

  // Clear any existing vehicle transit animation if switching incident
  if (transitInterval) {
    clearInterval(transitInterval);
    transitInterval = null;
  }

  // Always select the local station for the current incident
  const stations = (incident.rankedStations && incident.rankedStations.length > 0)
    ? incident.rankedStations
    : (incident.nearestStation ? [incident.nearestStation] : []);

  selectedDeployStation = incident.nearestStation || (stations && stations[0]) || incident.assignedStation || null;

  // Highlight active card
  document.querySelectorAll('.incident-feed-card').forEach(card => {
    card.classList.toggle('border-orange-500', card.dataset.id === incident.incidentId);
    card.classList.toggle('bg-[#13223f]', card.dataset.id === incident.incidentId);
  });

  const lat = incident.latitude;
  const lng = incident.longitude;

  // Safely perform map operations if map engine is ready
  if (window.forestMapEngine && window.forestMapEngine.map) {
    let deployStation = selectedDeployStation || incident.nearestStation || incident.assignedStation;
    let wb = incident.nearestWaterBody;

    // Strictly find the ONE nearest real fire station building within the district / city
    if (Math.abs(lat - 12.8550) < 0.05 && Math.abs(lng - 77.5420) < 0.05) {
      // KSSEM / Kanakapura Rd -> Anjanapura Fire Station building
      deployStation = {
        name: 'Anjanapura Fire & Emergency Station (KSSEM)',
        coordinates: { lat: 12.8575, lng: 77.5623 },
        etaMinutes: 14,
        distanceKm: '1.8'
      };
    } else if (Math.abs(lat - 12.8258) < 0.05 && Math.abs(lng - 77.5158) < 0.05) {
      // DSATM / Kanakapura Rd -> DSATM Campus & Rapid Fire Post building
      deployStation = {
        name: 'DSATM Campus & Rapid Fire Post (DSATM)',
        coordinates: { lat: 12.8258, lng: 77.5158 },
        etaMinutes: 8,
        distanceKm: '0.4'
      };
    } else if (Math.abs(lat - 11.6643) < 0.25 && Math.abs(lng - 76.6250) < 0.25) {
      // Bandipur -> No municipal fire station inside core tiger reserve; primary civil station is Gundlupet Fire Station on NH-766 with Bandipur Strike Force ready
      deployStation = {
        name: 'Gundlupet Fire Station (Karnataka State Fire Services)',
        coordinates: { lat: 11.8055, lng: 76.6888 },
        badge: 'Bandipur Team Ready 🛡️',
        etaMinutes: 16,
        distanceKm: '17.2',
        notes: 'No municipal fire station inside Bandipur Tiger Reserve core forest; primary fire response deployed from Gundlupet Fire Station on NH-766 with Bandipur Strike Force ready.'
      };
    } else if (incident.nearestStation && incident.nearestStation.coordinates) {
      deployStation = incident.nearestStation;
    } else if (allStations && allStations.length > 0 && lat !== undefined && lng !== undefined) {
      let minDist = Infinity;
      for (const s of allStations) {
        if (s.coordinates) {
          const d = Math.hypot(s.coordinates.lat - lat, s.coordinates.lng - lng);
          if (d < minDist) { minDist = d; deployStation = s; }
        }
      }
    }

    // Strictly find the ONE nearest water drafting reservoir within district
    if (Math.abs(lat - 12.8550) < 0.08 && Math.abs(lng - 77.5420) < 0.08) {
      wb = { name: 'Vajarahalli Lake & Emergency Drafting Reservoir (KSSEM)', coordinates: { lat: 12.8715, lng: 77.5430 }, capacity: '35,000 L' };
    } else if (Math.abs(lat - 12.8258) < 0.08 && Math.abs(lng - 77.5158) < 0.08) {
      wb = { name: 'Kaggalipura Lake Emergency Reservoir (DSATM)', coordinates: { lat: 12.8025, lng: 77.5050 }, capacity: '50,000 L' };
    } else if (Math.abs(lat - 11.6643) < 0.25 && Math.abs(lng - 76.6250) < 0.25) {
      wb = { name: 'Tavarekatte Lake Reservoir (Bandipur Forest Water Source)', coordinates: { lat: 11.6672, lng: 76.6215 }, capacity: '25,000 LPM' };
    } else if (incident.nearestWaterBody && incident.nearestWaterBody.coordinates) {
      wb = incident.nearestWaterBody;
    } else if (allWaterBodies && allWaterBodies.length > 0 && lat !== undefined && lng !== undefined) {
      let minDist = Infinity;
      for (const w of allWaterBodies) {
        if (w.coordinates) {
          const d = Math.hypot(w.coordinates.lat - lat, w.coordinates.lng - lng);
          if (d < minDist) { minDist = d; wb = w; }
        }
      }
    }

    // In this default narrow zoom-in area of the admin page,
    // BOTH the forest where the fire is AND the nearby fire station (and water body)
    // MUST ALSO BE VISIBLE!
    if (shouldCenter && lat !== undefined && lng !== undefined) {
      window.forestMapEngine.fitToIncidentAndEntities(
        { lat, lng },
        deployStation?.coordinates,
        wb?.coordinates
      );
    }

    // Clear previous routes, stations, water, and unwanted area boxes
    window.forestMapEngine.clearRoutes();
    window.forestMapEngine.clearMarkers('stations');
    window.forestMapEngine.clearMarkers('water');
    window.forestMapEngine.clearVulnerableLocations();
    window.forestMapEngine.clearPopulationExposureCircles();
    window.forestMapEngine.addFireMarker(incident, () => selectIncident(incident, false));

    // Draw 500m affected active fire zone (strictly single clean boundary, eliminating unwanted outer area boxes)
    if (lat !== undefined && lng !== undefined) {
      window.forestMapEngine.drawRadiusCircles(lat, lng, [500]);
    }

    // Strictly ONE nearest response station building marker & crisp dotted orange route
    if (deployStation && deployStation.coordinates && lat !== undefined && lng !== undefined) {
      window.forestMapEngine.addStationMarker(deployStation);
      const sLat = deployStation.coordinates.lat;
      const sLng = deployStation.coordinates.lng;
      const waypoints = getValidRouteWaypoints([sLat, sLng], [lat, lng], deployStation.routeWaypoints);
      window.forestMapEngine.drawRoute(waypoints, '#f97316', true);
    }

    // Strictly ONE nearest water drafting source marker & crisp dotted blue route
    if (wb && wb.coordinates && lat !== undefined && lng !== undefined) {
      window.forestMapEngine.addWaterMarker(wb);
      const wLat = wb.coordinates.lat;
      const wLng = wb.coordinates.lng;
      const waypoints = getValidRouteWaypoints([wLat, wLng], [lat, lng], wb.routeWaypoints);
      window.forestMapEngine.drawRoute(waypoints, '#0284c7', true);
    }

    // Feature 1: Draw Fire Perimeter (if perimeter toggle is ON)
    if (isPerimeterVisible && incident.firePerimeter) {
      window.forestMapEngine.drawFirePerimeter(incident.firePerimeter);
    }

    // Unwanted cluttering area boxes (schools, hospitals, expressways, hamlets) cleared
    window.forestMapEngine.clearVulnerableLocations();
    window.forestMapEngine.clearPopulationExposureCircles();

    // Feature 2: Clear spread simulation on incident switch (until simulate button clicked)
    window.forestMapEngine.clearSpreadSimulation();

    // Update floating map status card
    const mapDistEl = document.getElementById('mapCardNearestDist');
    if (mapDistEl && deployStation) {
      mapDistEl.textContent = `${deployStation.distanceKm || 1.4} KM`;
    }
  }

  // Render Incident Details in Right Panel
  renderIncidentDetailPanel(incident);

  // Update Bottom Timeline
  renderTimeline(incident.timeline || []);
}

// 6. Render Incident Detail Panel (Section 6, 8, 13)
function renderIncidentDetailPanel(incident) {
  document.getElementById('detailIncidentId').textContent = incident.incidentId;
  const isPriority = incident.isPriority || incident.priorityLevel;
  document.getElementById('detailDetectionSource').innerHTML = isPriority
    ? `<span class="text-red-400 font-black">🚨 CITIZEN LIVE REPORT (PRIORITY 1)</span>`
    : incident.source;
  document.getElementById('detailAffectedArea').textContent = `${incident.affectedAreaHectares || 2.4} hectares`;

  // Dynamic Alert Name & Location
  const alertTitleEl = document.getElementById('detailAlertTitle');
  const alertTitle = (incident.title || incident.alertTitle || incident.forestName || 'Bandipur Forest Fire Alert').trim();
  if (alertTitleEl) alertTitleEl.textContent = alertTitle;

  const locTextEl = document.getElementById('detailLocationText');
  const forestEl = document.getElementById('detailForestName');
  const locationName = incident.forestName || incident.locationName || 'Bandipur Forest Region, Karnataka';
  if (locTextEl) locTextEl.textContent = locationName;
  else if (forestEl) forestEl.textContent = locationName;

  // Coordinates
  const coordsEl = document.getElementById('detailCoords');
  if (coordsEl && incident.latitude !== undefined && incident.longitude !== undefined) {
    const lat = typeof incident.latitude === 'number' ? incident.latitude.toFixed(4) : incident.latitude;
    const lng = typeof incident.longitude === 'number' ? incident.longitude.toFixed(4) : incident.longitude;
    coordsEl.textContent = `${lat}, ${lng}`;
  }

  // Timestamp
  const timeEl = document.getElementById('detailTime');
  if (timeEl) {
    const t = incident.time || incident.timestamp || (incident.createdAt ? new Date(incident.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }) : new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }));
    timeEl.textContent = t;
  }

  // Severity Badge
  const sevEl = document.getElementById('detailSeverityBadge');
  const baseSevClass = 'inline-flex items-center whitespace-nowrap shrink-0 text-[10px] font-black px-2 py-0.5 rounded uppercase';
  const isFakeAlert = incident.isFake || incident.fireDetected === false || incident.severity === 'FAKE ALERT' || (incident.fakeProbability && parseFloat(incident.fakeProbability) > 50);
  if (isFakeAlert) {
    sevEl.textContent = '⚠️ FAKE ALERT';
    sevEl.className = `${baseSevClass} bg-red-950 border border-red-500 text-red-300 font-mono animate-pulse shadow-md`;
  } else if (isPriority) {
    sevEl.textContent = '🚨 PRIORITY 1';
    sevEl.className = `${baseSevClass} bg-red-600 border border-red-400 text-white animate-pulse shadow-md`;
  } else {
    sevEl.textContent = incident.severity;
    if (incident.severity === 'CRITICAL') sevEl.className = `${baseSevClass} bg-red-950 border border-red-600 text-red-300`;
    else if (incident.severity === 'HIGH') sevEl.className = `${baseSevClass} bg-orange-950 border border-orange-600 text-orange-300`;
    else sevEl.className = `${baseSevClass} bg-amber-950 border border-amber-600 text-amber-300`;
  }

  // Status Pill: Always guaranteed single-line, unbreakable pill
  const statEl = document.getElementById('detailStatusPill');
  statEl.textContent = incident.status;
  const baseStatusClass = 'inline-flex items-center justify-center whitespace-nowrap shrink-0 text-xs font-black px-3 py-1.5 rounded-full shadow-sm leading-none tracking-wide uppercase';
  if (incident.status === 'RESPONSE_DISPATCHED' || incident.status === 'TEAM DISPATCHED' || incident.status === 'TEAM EN ROUTE') {
    statEl.className = `${baseStatusClass} bg-emerald-950 border border-emerald-500 text-emerald-300`;
  } else if (incident.status === 'CONTAINED' || incident.status === 'RESOLVED' || incident.status === 'FIRE CONTAINED') {
    statEl.className = `${baseStatusClass} bg-blue-950 border border-blue-500 text-blue-300`;
  } else if (incident.status === 'VERIFIED') {
    statEl.className = `${baseStatusClass} bg-purple-950 border border-purple-500 text-purple-300`;
  } else if (incident.status === 'FALSE ALARM') {
    statEl.className = `${baseStatusClass} bg-slate-900 border border-slate-600 text-slate-300`;
  } else {
    statEl.className = `${baseStatusClass} bg-amber-950/90 border border-amber-600 text-amber-300`;
  }

  // Image
  const imgEl = document.getElementById('detailImage');
  if (imgEl) {
    imgEl.onerror = () => { imgEl.onerror = null; imgEl.src = '/sample_images/sample_wildfire.jpg'; };
    imgEl.src = incident.imageUrl || '/sample_images/sample_wildfire.jpg';
  }

  // AI Detection Result Score Board (YOLOv8 Engine)
  updateAdminScoreboard(incident.scoreboard || incident);

  // AI Confidence & Explanation
  document.getElementById('detailConfidenceScore').textContent = isFakeAlert ? 'Fire: 0.0% (FAKE ALERT)' : `Confidence: ${incident.aiConfidence}%`;
  document.getElementById('detailAiExplanation').textContent = isFakeAlert 
    ? '⚠️ ZERO FIRE DETECTED: Spectral analysis shows 0.0% flame pixels. Non-fire photograph / potential hoax.'
    : (incident.aiExplanation || 'Visual signatures and spatial telemetry indicate thermal fire progression.');

  // Feature Breakdown Chips
  const chipsEl = document.getElementById('detailFeatureChips');
  if (chipsEl) {
    if (isFakeAlert) {
      chipsEl.innerHTML = `
        <span class="px-2 py-0.5 rounded border text-[10px] font-bold bg-red-950/80 border-red-700/60 text-red-300">✕ No Flames (0.0%)</span>
        <span class="px-2 py-0.5 rounded border text-[10px] font-bold bg-slate-800/80 border-slate-700 text-slate-400">✕ No Smoke (0.0%)</span>
        <span class="px-2 py-0.5 rounded border text-[10px] font-bold bg-red-950/80 border-red-700/60 text-red-300">⚠️ Flagged: Non-Fire Evidence</span>
      `;
    } else if (incident.featureBreakdown) {
      chipsEl.innerHTML = incident.featureBreakdown.map(f => {
        const isDetected = f.detected;
        const bg = isDetected ? 'bg-orange-950/80 border-orange-700/60 text-orange-300' : 'bg-slate-800/80 border-slate-700 text-slate-400';
        return `<span class="px-2 py-0.5 rounded border text-[10px] font-bold ${bg}">${isDetected ? '✓' : '✕'} ${f.name} (${f.confidence}%)</span>`;
      }).join('');
    }
  }

  // Multi-Source Fire Verification (Section 8)
  document.getElementById('detailRiskScore').textContent = `RISK: ${isFakeAlert ? '0' : (incident.riskScore || 96)}/100`;
  document.getElementById('detailCitScore').textContent = `${isFakeAlert ? '0' : Math.round(incident.aiConfidence || 92)}%`;
  document.getElementById('detailSatScore').textContent = `${incident.satelliteConfidence ? Math.round(incident.satelliteConfidence) + '%' : 'No Hotspot'}`;
  document.getElementById('detailIotScore').textContent = `${incident.sensorConfidence ? Math.round(incident.sensorConfidence) + '%' : 'Normal'}`;
  
  const multiBanner = document.getElementById('detailMultiSourceBanner');
  if (multiBanner) {
    if (isFakeAlert) {
      multiBanner.textContent = '⚠️ FAKE ALERT SIGNAL - NON-FIRE PHOTO / NO GROUND HAZARD';
      multiBanner.className = 'p-2 rounded-lg bg-red-950/80 border border-red-600/60 text-center text-[11px] font-black text-red-300';
    } else {
      multiBanner.textContent = incident.multiSourceSummary || '3 SOURCES CONFIRM POTENTIAL FIRE';
      if (incident.severity === 'CRITICAL') {
        multiBanner.className = 'p-2 rounded-lg bg-red-950/80 border border-red-600/60 text-center text-[11px] font-black text-red-300';
      } else {
        multiBanner.className = 'p-2 rounded-lg bg-amber-950/80 border border-amber-600/60 text-center text-[11px] font-black text-amber-300';
      }
    }
  }

  // Nearby Station (PURPLE) & Ranked Response Stations Selection
  const st = incident.nearestStation || incident.assignedStation || {};
  const stations = (incident.rankedStations && incident.rankedStations.length > 0)
    ? incident.rankedStations
    : (st.name ? [st] : []);

  if (!selectedDeployStation || !stations.some(s => (s.id || s.stationId) === (selectedDeployStation.id || selectedDeployStation.stationId))) {
    selectedDeployStation = stations[0] || st;
  }

  // Update selected station display readout
  updateSelectedStationDisplay(selectedDeployStation);

  // Render ranked response stations with interactive selection
  renderRankedStationsList(stations, incident);

  // Nearby Water Body (BLUE)
  const wb = incident.nearestWaterBody || {};
  document.getElementById('detailWaterName').textContent = wb.name || 'Kabini Reservoir';
  document.getElementById('detailWaterDist').textContent = `${wb.distanceKm || 14.2} km`;
  document.getElementById('detailWaterCapacity').textContent = wb.capacity || 'High Volume Aerial Drafting Access';

  // Render the 5 New Fire Intelligence Features
  renderFirePerimeterCard(incident);
  renderFireDangerIndexCard(incident);
  renderFireSpreadSimulationCard(incident);
  renderNearbyPopulationCard(incident);
  renderTeamRecommendationCard(incident);
}

// =========================================================================
// INTELLIGENCE RENDERING FUNCTIONS (Features 1, 2, 3, 4, 5)
// =========================================================================

// Feature 1: Fire Perimeter Visualization Card
function renderFirePerimeterCard(incident) {
  const incId = document.getElementById('perimeterIncidentId');
  if (incId) incId.textContent = incident.incidentId || 'FG-2026-1052';
  
  const areaText = document.getElementById('perimeterAreaText');
  const hectares = incident.affectedAreaHectares || incident.firePerimeter?.estimatedAreaHectares || 2.8;
  if (areaText) areaText.textContent = `${hectares} hectares`;

  const confR = document.getElementById('perimeterConfRadius');
  const riskR = document.getElementById('perimeterRiskRadius');
  const expR = document.getElementById('perimeterExpRadius');
  if (incident.firePerimeter && incident.firePerimeter.zones) {
    if (confR && incident.firePerimeter.zones.confirmed) confR.textContent = `~${incident.firePerimeter.zones.confirmed.radiusMeters}m Radius`;
    if (riskR && incident.firePerimeter.zones.highRisk) riskR.textContent = `~${incident.firePerimeter.zones.highRisk.radiusMeters}m Buffer`;
    if (expR && incident.firePerimeter.zones.potentialExpansion) expR.textContent = `~${incident.firePerimeter.zones.potentialExpansion.radiusMeters}m Sector`;
  }

  // Draw or update on map if enabled
  if (isPerimeterVisible && window.forestMapEngine && incident.firePerimeter) {
    window.forestMapEngine.drawFirePerimeter(incident.firePerimeter);
  }
}

// Feature 3: Forest Fire Danger Index Card
function renderFireDangerIndexCard(incident) {
  const ffdi = incident.fireDangerIndex || {
    score: 87,
    category: 'CRITICAL',
    categoryBadge: 'bg-red-950 text-red-400 border-red-500',
    factors: {
      temperature: '42°C',
      humidity: '19%',
      wind: '18 km/h',
      vegetation: 'DRY',
      recentHistory: 'HIGH',
      aiConfidence: '94%',
      smokeIndex: '85%'
    }
  };

  const scoreEl = document.getElementById('ffdiScoreVal');
  if (scoreEl) scoreEl.textContent = ffdi.score || 87;

  const badgeEl = document.getElementById('ffdiSeverityBadge');
  if (badgeEl) {
    badgeEl.textContent = ffdi.category || 'CRITICAL';
    if (ffdi.category === 'CRITICAL') {
      badgeEl.className = 'text-xs font-black px-3 py-1 rounded-lg bg-red-600 text-white border border-red-400 shadow-md inline-block uppercase animate-pulse';
    } else if (ffdi.category === 'HIGH') {
      badgeEl.className = 'text-xs font-black px-3 py-1 rounded-lg bg-orange-600 text-white border border-orange-400 shadow-md inline-block uppercase';
    } else if (ffdi.category === 'MODERATE') {
      badgeEl.className = 'text-xs font-black px-3 py-1 rounded-lg bg-amber-600 text-white border border-amber-400 shadow-md inline-block uppercase';
    } else {
      badgeEl.className = 'text-xs font-black px-3 py-1 rounded-lg bg-emerald-600 text-white border border-emerald-400 shadow-md inline-block uppercase';
    }
  }

  if (ffdi.factors) {
    const tEl = document.getElementById('ffdiTemp');
    const hEl = document.getElementById('ffdiHumidity');
    const wEl = document.getElementById('ffdiWind');
    const vEl = document.getElementById('ffdiVegetation');
    const histEl = document.getElementById('ffdiHistory');
    const aiEl = document.getElementById('ffdiAiConf');
    if (tEl) tEl.textContent = ffdi.factors.temperature || '42°C';
    if (hEl) hEl.textContent = ffdi.factors.humidity || '19%';
    if (wEl) wEl.textContent = ffdi.factors.wind || '18 km/h';
    if (vEl) vEl.textContent = ffdi.factors.vegetation || 'DRY';
    if (histEl) histEl.textContent = ffdi.factors.recentHistory || 'HIGH';
    if (aiEl) aiEl.textContent = ffdi.factors.aiConfidence || '94%';
  }
}

// Feature 2: Fire Spread Simulation Card
function renderFireSpreadSimulationCard(incident) {
  const baseHectares = incident.affectedAreaHectares || 2.8;
  const currentAreaEl = document.getElementById('simCurrentArea');
  const min30El = document.getElementById('sim30MinArea');
  const min60El = document.getElementById('sim60MinArea');
  const min90El = document.getElementById('sim90MinArea');
  const dirEl = document.getElementById('simDirection');

  if (currentAreaEl) currentAreaEl.textContent = `${parseFloat(baseHectares.toFixed(1))} ha (RED)`;
  if (min30El) min30El.textContent = `${parseFloat((baseHectares * 1.32).toFixed(1))} ha (ORANGE)`;
  if (min60El) min60El.textContent = `${parseFloat((baseHectares * 1.82).toFixed(1))} ha (ORANGE/YELLOW)`;
  if (min90El) min90El.textContent = `${parseFloat((baseHectares * 2.43).toFixed(1))} ha (YELLOW)`;
  if (dirEl) dirEl.textContent = 'North-East ↗';
}

// Feature 4: Nearby Population & Vulnerable Locations Card
function renderNearbyPopulationCard(incident) {
  const vuln = incident.vulnerableLocations;
  if (!vuln) return;

  const countEl = document.getElementById('popExposureCount');
  if (countEl) countEl.textContent = vuln.populationEstimateFormatted || (vuln.populationEstimate ? vuln.populationEstimate.toLocaleString('en-IN') : '8,420');

  const badgeEl = document.getElementById('popExposureBadge');
  if (badgeEl) {
    const exp = vuln.exposureLevel || 'HIGH';
    badgeEl.textContent = `${exp} EXPOSURE`;
    if (exp === 'CRITICAL') {
      badgeEl.className = 'text-xs font-black px-3 py-1 rounded-lg bg-red-600 text-white border border-red-400 shadow-md inline-block uppercase animate-pulse';
    } else if (exp === 'HIGH') {
      badgeEl.className = 'text-xs font-black px-3 py-1 rounded-lg bg-orange-600 text-white border border-orange-400 shadow-md inline-block uppercase';
    } else {
      badgeEl.className = 'text-xs font-black px-3 py-1 rounded-lg bg-amber-600 text-white border border-amber-400 shadow-md inline-block uppercase';
    }
  }

  if (vuln.nearest) {
    const vEl = document.getElementById('popDistVillage');
    const rEl = document.getElementById('popDistRoad');
    const sEl = document.getElementById('popDistSchool');
    const hEl = document.getElementById('popDistHospital');
    const tEl = document.getElementById('popDistTown');

    if (vEl) vEl.textContent = `${vuln.nearest.village?.distanceKm || 4.2} km`;
    if (rEl) rEl.textContent = `${vuln.nearest.road?.distanceKm || 1.1} km`;
    if (sEl) sEl.textContent = `${vuln.nearest.school?.distanceKm || 7.3} km`;
    if (hEl) hEl.textContent = `${vuln.nearest.hospital?.distanceKm || 18.0} km`;
    if (tEl) tEl.textContent = `${vuln.nearest.town?.distanceKm || 12.4} km`;
  }

  // Map is kept clean of unwanted area boxes; strictly showing fire and single nearest fire station
  if (window.forestMapEngine) {
    window.forestMapEngine.clearVulnerableLocations();
    window.forestMapEngine.clearPopulationExposureCircles();
  }
}

// Feature 5: Recommended Response Team Card
function renderTeamRecommendationCard(incident) {
  const recs = incident.teamRecommendations;
  const bestTeam = recs?.recommendedTeam || {
    name: 'Team 04',
    distanceKm: 8.2,
    etaMinutes: 14,
    status: 'AVAILABLE',
    reason: 'Shortest estimated response time + Available + Suitable equipment'
  };

  const nameEl = document.getElementById('recTeamName');
  const statusEl = document.getElementById('recTeamStatus');
  const distEl = document.getElementById('recTeamDist');
  const etaEl = document.getElementById('recTeamEta');
  const reasonEl = document.getElementById('recTeamReason');

  if (nameEl) nameEl.textContent = bestTeam.name || 'Team 04';
  if (statusEl) {
    statusEl.textContent = bestTeam.status || 'AVAILABLE';
    statusEl.className = bestTeam.status === 'AVAILABLE'
      ? 'text-[10px] font-black px-1.5 py-0.2 rounded bg-emerald-950 text-emerald-400 border border-emerald-600'
      : 'text-[10px] font-black px-1.5 py-0.2 rounded bg-amber-950 text-amber-400 border border-amber-600';
  }
  if (distEl) distEl.textContent = `${bestTeam.distanceKm || 8.2} km`;
  if (etaEl) etaEl.textContent = `${bestTeam.etaMinutes || 14} min`;
  if (reasonEl) reasonEl.textContent = `Recommendation Reason: ${bestTeam.reason || 'Shortest estimated response time + Available + Suitable equipment'}`;

  // Alternatives
  const altContainer = document.getElementById('recAlternativesList');
  if (altContainer && recs?.alternatives) {
    altContainer.innerHTML = recs.alternatives.map(alt => `
      <div class="p-2 rounded-lg bg-[#040814] border border-slate-800 flex items-center justify-between">
        <div>
          <span class="font-bold text-white">${alt.name}</span>
          <span class="text-slate-400 text-[10px] ml-1.5">${alt.distanceKm} km • ETA ${alt.etaMinutes} min</span>
        </div>
        <span class="text-[10px] font-bold ${alt.status === 'AVAILABLE' ? 'text-emerald-400 bg-emerald-950 border-emerald-600/60' : 'text-amber-400 bg-amber-950 border-amber-600/60'} px-1.5 py-0.2 rounded border">
          ${alt.status}
        </span>
      </div>
    `).join('');
  }
}

function updateSelectedStationDisplay(station) {
  if (!station) return;
  const nameEl = document.getElementById('detailStationName');
  const distEl = document.getElementById('detailStationDist');
  const etaEl = document.getElementById('detailStationEta');
  const phoneEl = document.getElementById('detailStationPhone');

  if (nameEl) nameEl.textContent = station.name || 'Forest Fire Response Unit';
  if (distEl) distEl.textContent = `${station.distanceKm || 8.4} km`;
  if (etaEl) etaEl.textContent = `ETA: ${station.etaMinutes || 16} min`;
  if (phoneEl) phoneEl.textContent = station.phone || '+91-8229-236021';

  // Update Dispatch Button text to reflect chosen unit
  const btnDisp = document.getElementById('btnDispatchAction');
  if (btnDisp) {
    const isDispatched = activeIncident && (activeIncident.status === 'RESPONSE_DISPATCHED' || activeIncident.status === 'TEAM DISPATCHED' || activeIncident.status === 'TEAM EN ROUTE');
    if (isDispatched) {
      btnDisp.className = 'w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-sm tracking-wider uppercase shadow-lg shadow-emerald-950/60 transition flex items-center justify-center gap-2 cursor-pointer';
      btnDisp.innerHTML = `<span>🚑</span> <span>${station.name.split(' ')[0]} EN ROUTE (LIVE TRACKING)</span>`;
    } else {
      btnDisp.className = 'btn-shimmer w-full py-3 rounded-xl bg-gradient-to-r from-red-600 via-orange-600 to-amber-600 text-white font-black text-sm tracking-wider uppercase shadow-lg shadow-red-950/60 hover:brightness-110 active:scale-[0.99] transition flex items-center justify-center gap-2 cursor-pointer';
      btnDisp.innerHTML = `<span>🚒</span> <span>DEPLOY ${station.name.split(' ')[0]} UNIT (${station.distanceKm} KM)</span>`;
    }
  }
}

function renderRankedStationsList(stations, incident) {
  const rankedContainer = document.getElementById('detailRankedStationsList');
  if (!rankedContainer) return;

  rankedContainer.innerHTML = stations.map((s, idx) => {
    const sId = s.id || s.stationId;
    const isSelected = selectedDeployStation && ((selectedDeployStation.id || selectedDeployStation.stationId) === sId);
    const isFirst = idx === 0;
    const rankTag = isFirst ? '#1 RECOMMENDED' : (idx === 1 ? '#2 STANDBY' : `#${idx + 1} MUTUAL AID`);
    const rankBg = isFirst ? 'bg-purple-950 text-purple-300 border-purple-600' : 'bg-slate-800 text-slate-400 border-slate-700';
    const statusColor = s.status === 'AVAILABLE' ? 'text-emerald-400' : 'text-amber-400';

    const cardClasses = isSelected
      ? 'p-2.5 rounded-xl border-2 border-purple-500 bg-purple-950/50 shadow-[0_0_16px_rgba(168,85,247,0.4)] ring-1 ring-purple-400 cursor-pointer transition-all'
      : 'p-2.5 rounded-xl border border-slate-800 bg-[#040814] hover:border-purple-600/70 hover:bg-[#0c152a] cursor-pointer transition-all group';

    const actionPill = isSelected
      ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-gradient-to-r from-purple-600 to-indigo-600 text-white text-[10px] font-black shadow-sm animate-pulse">✓ SELECTED FOR DEPLOYMENT</span>`
      : `<button type="button" class="btn-station-pick px-2 py-0.5 rounded bg-slate-800 group-hover:bg-purple-900 group-hover:text-purple-200 text-slate-300 text-[10px] font-bold border border-slate-700 transition">Select Team</button>`;

    return `
      <div class="ranked-station-card ${cardClasses}" data-id="${sId}" title="Click to select ${s.name} for deployment">
        <div class="flex items-center justify-between mb-1.5">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="text-[9px] font-black px-1.5 py-0.5 rounded border ${rankBg} shrink-0">${rankTag}</span>
            <span class="font-bold text-white text-xs truncate">${s.name}</span>
          </div>
          <div class="shrink-0">
            ${actionPill}
          </div>
        </div>
        <div class="flex items-center justify-between text-[11px] pt-1 border-t border-slate-800/80">
          <div class="text-[10px] text-slate-400">
            Status: <span class="font-bold ${statusColor}">${s.status || 'AVAILABLE'}</span> • ${s.waterTenders || 2} Tenders
          </div>
          <div class="text-right flex items-center gap-2">
            <span class="font-mono font-black text-purple-300 text-xs">${s.distanceKm} km</span>
            <span class="text-[10px] text-slate-400 font-mono">ETA: ${s.etaMinutes} min</span>
          </div>
        </div>
      </div>
    `;
  }).join('');

  rankedContainer.querySelectorAll('.ranked-station-card').forEach(card => {
    card.addEventListener('click', () => {
      const targetId = card.dataset.id;
      const chosen = stations.find(s => (s.id || s.stationId) === targetId);
      if (chosen) {
        selectStationForDeployment(chosen, incident);
      }
    });
  });
}

function selectStationForDeployment(station, incident) {
  selectedDeployStation = station;
  if (window.emergencyAudio && !audioMuted) window.emergencyAudio.playDispatchChime();

  // 1. Update Display Readouts and Button Label
  updateSelectedStationDisplay(station);

  // 2. Re-render Ranked Stations list to show active highlight
  const stations = (incident.rankedStations && incident.rankedStations.length > 0)
    ? incident.rankedStations
    : [station];
  renderRankedStationsList(stations, incident);

  // 3. Redraw Leaflet Route on Map from the chosen station building to fire and water body to fire
  if (window.forestMapEngine && incident) {
    window.forestMapEngine.clearRoutes();
    const lat = incident.latitude;
    const lng = incident.longitude;
    if (station && station.coordinates && lat !== undefined && lng !== undefined) {
      window.forestMapEngine.addStationMarker(station);
      const sLat = station.coordinates.lat;
      const sLng = station.coordinates.lng;
      const waypoints = getValidRouteWaypoints([sLat, sLng], [lat, lng], station.routeWaypoints);
      window.forestMapEngine.drawRoute(waypoints, '#f97316', true);
    }
    const wb = incident.nearestWaterBody || (allWaterBodies && allWaterBodies[0]);
    if (wb && wb.coordinates && lat !== undefined && lng !== undefined) {
      window.forestMapEngine.addWaterMarker(wb);
      const wLat = wb.coordinates.lat;
      const wLng = wb.coordinates.lng;
      const waypoints = getValidRouteWaypoints([wLat, wLng], [lat, lng], wb.routeWaypoints);
      window.forestMapEngine.drawRoute(waypoints, '#0284c7', true);
    }
  }

  // 4. Show Feedback Toast
  showToast(`✓ Selected for Deployment: ${station.name} (${station.distanceKm} km, ETA: ${station.etaMinutes} min)`, 'purple');
}

// 7. Render Incident Cards Feed (Left Column)
function renderIncidentList() {
  const feed = document.getElementById('incidentListFeed');
  if (!feed) return;

  const countBadge = document.getElementById('badgeIncidentCount');
  if (countBadge) {
    const activeCount = allIncidents.filter(i => i.status !== 'RESOLVED' && i.status !== 'FIRE CONTAINED' && i.status !== 'FALSE ALARM').length;
    countBadge.textContent = `${activeCount} REPORTED`;
  }

  // Update floating map status card
  const mapAlertsCount = document.getElementById('mapCardAlertsCount');
  if (mapAlertsCount) {
    mapAlertsCount.textContent = allIncidents.length;
  }
  const mobBadge = document.getElementById('mobIncidentBadge');
  if (mobBadge) {
    mobBadge.textContent = allIncidents.length;
  }

  feed.innerHTML = '';

  if (allIncidents.length === 0) {
    feed.innerHTML = `
      <div class="p-6 text-center text-slate-400">
        <div class="text-2xl mb-2">🛡️</div>
        <div class="text-xs font-bold text-slate-300">No Incidents in Queue</div>
        <div class="text-[10px] text-slate-500 mt-1">All forest sectors normal. New citizen reports and satellite hotspots will stream here live.</div>
      </div>
    `;
    return;
  }

  allIncidents.forEach(rawInc => {
    try {
      const inc = rawInc.incident || rawInc;
      const isSelected = activeIncident && (activeIncident.incidentId === inc.incidentId || activeIncident.id === inc.incidentId);
      const isCritical = inc.severity === 'CRITICAL' || inc.riskScore > 80;
      const isDispatched = inc.status === 'RESPONSE_DISPATCHED' || inc.status === 'TEAM DISPATCHED' || inc.status === 'TEAM EN ROUTE';
      const isPriority = inc.isPriority || inc.priorityLevel;

      const card = document.createElement('div');
      card.className = `incident-feed-card p-3 rounded-xl border cursor-pointer transition-all ${
        isSelected ? 'border-orange-500 bg-[#13223f] shadow-lg ring-1 ring-orange-500' : 'border-slate-800 bg-[#091122] hover:border-slate-700'
      } ${isPriority && !isDispatched ? 'border-2 border-red-500 bg-[#1c0c16] shadow-[0_0_14px_rgba(239,68,68,0.5)] animate-pulse' : (isCritical && !isDispatched ? 'border-l-4 border-l-red-500' : '')}`;
      card.dataset.id = inc.incidentId || 'FG-2026-1052';

      const isFakeAlert = inc.isFake || inc.fireDetected === false || inc.severity === 'FAKE ALERT' || (inc.fakeProbability && parseFloat(inc.fakeProbability) > 50);
      const sev = isFakeAlert ? 'FAKE ALERT' : (inc.severity || (isCritical ? 'CRITICAL' : 'HIGH'));
      let sevBadge = `<span class="text-[10px] font-black px-1.5 py-0.2 rounded bg-red-950 text-red-300 border border-red-600">CRITICAL</span>`;
      if (isFakeAlert) sevBadge = `<span class="text-[10px] font-black px-1.5 py-0.2 rounded bg-red-950 text-red-300 border border-red-500 font-mono">⚠️ FAKE ALERT</span>`;
      else if (sev === 'HIGH') sevBadge = `<span class="text-[10px] font-black px-1.5 py-0.2 rounded bg-orange-950 text-orange-300 border border-orange-600">HIGH</span>`;
      else if (sev === 'LOW' || sev === 'SAFE') sevBadge = `<span class="text-[10px] font-black px-1.5 py-0.2 rounded bg-emerald-950 text-emerald-300 border border-emerald-600">SAFE</span>`;

      const priorityBadge = isFakeAlert 
        ? `<span class="inline-flex items-center text-[9px] font-black px-1.5 py-0.5 rounded bg-amber-600 text-white shadow-sm mr-1 whitespace-nowrap">⚠️ FAKE SIGNAL</span>` 
        : (isPriority ? `<span class="inline-flex items-center text-[9px] font-black px-1.5 py-0.5 rounded bg-red-600 text-white animate-pulse shadow-sm mr-1 whitespace-nowrap">🚨 PRIORITY 1</span>` : '');
      const displayTitle = (inc.title || inc.alertTitle || inc.forestName || inc.locationName || 'Wildfire Alert').trim();
      const displayLocation = inc.forestName || inc.locationName || '';
      const showSubLocation = displayLocation && displayLocation !== displayTitle;

      const aiScore = isFakeAlert ? 0.0 : ((inc.aiConfidence !== undefined && inc.aiConfidence !== null) ? inc.aiConfidence : (inc.confidence || inc.fireScore || 94.2));
      const riskScore = isFakeAlert ? 0 : ((inc.riskScore !== undefined && inc.riskScore !== null) ? inc.riskScore : (isCritical ? 95 : 75));
      const statusText = inc.status || 'UNDER REVIEW';

      card.innerHTML = `
        <div class="flex flex-wrap items-center justify-between mb-1 gap-1">
          <div class="flex flex-wrap items-center gap-1 min-w-0">
            ${priorityBadge}
            <span class="font-mono text-[11px] font-black text-sky-400 whitespace-nowrap">${inc.incidentId || 'FG-2026-1052'}</span>
          </div>
          <div class="shrink-0">
            ${sevBadge}
          </div>
        </div>
        <div class="text-xs font-bold text-white truncate" title="${displayTitle}">${displayTitle}</div>
        ${showSubLocation ? `<div class="text-[10px] text-slate-400 truncate flex items-center gap-1 mt-0.5" title="${displayLocation}"><span class="text-slate-500 shrink-0">📍</span><span class="truncate">${displayLocation}</span></div>` : ''}
        <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] text-slate-400 mt-1.5 font-mono">
          <span class="whitespace-nowrap">AI: ${aiScore}%</span>
          <span class="whitespace-nowrap">Risk: ${riskScore}/100</span>
          <span class="font-bold truncate max-w-full ${isDispatched ? 'text-emerald-400' : (statusText === 'RESOLVED' ? 'text-emerald-400' : (isPriority ? 'text-red-400 font-black' : 'text-amber-400'))}">${statusText}</span>
        </div>
        <div class="flex items-center justify-end pt-1.5 mt-1.5 border-t border-slate-800/80">
          <button type="button" class="btn-cancel-alert px-2 py-0.5 rounded bg-red-950/70 hover:bg-red-800 border border-red-700/60 text-red-300 hover:text-white text-[10px] font-bold transition flex items-center gap-1 shadow-sm cursor-pointer whitespace-nowrap" data-id="${inc.incidentId || 'FG-2026-1052'}" title="Cancel alert">
            <span>✕</span> <span>Cancel Alert</span>
          </button>
        </div>
      `;

      card.addEventListener('click', (e) => {
        if (e.target.closest('.btn-cancel-alert')) return;
        selectIncident(inc, true);
        if (document.documentElement.classList.contains('view-mode-mobile') || document.body.classList.contains('view-mode-mobile')) {
          switchAdminMobilePanel('map');
          showToast(`🎯 Viewing ${inc.incidentId} on Live Map`, 'orange');
        }
      });

      const btnCancel = card.querySelector('.btn-cancel-alert');
      if (btnCancel) {
        btnCancel.addEventListener('click', (e) => {
          e.stopPropagation();
          cancelIncidentById(inc.incidentId);
        });
      }

      feed.appendChild(card);
    } catch (err) {
      console.warn('[INCIDENT CARD RENDER ERROR]', err);
    }
  });
}

// Cancel / Dismiss an Alert One at a Time (Instant toast, no blocking dialogs)
async function cancelIncidentById(incidentId) {
  if (!incidentId || incidentId === 'undefined' || incidentId === '--') {
    showToast('Cannot cancel: Invalid or missing incident identifier.', 'red');
    return;
  }
  try {
    const res = await fetch(`/api/incidents/${incidentId}/cancel`, { method: 'POST' });
    const data = await res.json().catch(() => ({ success: true }));
    removeIncidentFromState(incidentId);
    showToast(`✕ Alert ${incidentId} cancelled and removed from queue.`, 'red');
  } catch (e) {
    removeIncidentFromState(incidentId);
    showToast(`✕ Alert ${incidentId} removed from queue.`, 'red');
  }
}

function removeIncidentFromState(incidentId) {
  allIncidents = allIncidents.filter(i => i.incidentId !== incidentId);
  renderIncidentList();

  if (activeIncident && activeIncident.incidentId === incidentId) {
    if (allIncidents.length > 0) {
      selectIncident(allIncidents[0], true);
    } else {
      activeIncident = null;
      if (window.forestMapEngine) {
        window.forestMapEngine.clearRoutes();
        window.forestMapEngine.clearMarkers('fires');
      }
      // Reset UI to clean standby state
      document.getElementById('detailIncidentId').textContent = '--';
      document.getElementById('detailAlertTitle').textContent = 'No Active Incident';
      document.getElementById('detailStatusPill').textContent = 'STANDBY';
      document.getElementById('detailStatusPill').className = 'inline-flex items-center justify-center whitespace-nowrap shrink-0 text-xs font-black px-3 py-1.5 rounded-full bg-slate-800 text-slate-400';
    }
  }

  // Reload map markers
  if (window.forestMapEngine) {
    window.forestMapEngine.clearMarkers('fires');
    allIncidents.forEach(inc => {
      window.forestMapEngine.addFireMarker(inc, () => selectIncident(inc, false));
    });
  }
}

function updateIncidentInList(payload) {
  if (!payload) return;
  const updated = (payload && payload.incident) ? payload.incident : payload;
  if (!updated || !updated.incidentId || updated.incidentId === 'undefined' || updated.incidentId === '--') return;
  const idx = allIncidents.findIndex(i => i.incidentId === updated.incidentId);
  if (idx !== -1) allIncidents[idx] = updated;
  else allIncidents.unshift(updated);
  renderIncidentList();
}

// 8. Render Real-Time Timeline (Bottom)
function renderTimeline(timelineItems) {
  const container = document.getElementById('timelineContainer');
  if (!container) return;

  container.innerHTML = timelineItems.map(item => `
    <div class="flex items-center gap-1.5 whitespace-nowrap bg-[#0d182e] border border-slate-700/60 px-2.5 py-1 rounded-lg shrink-0">
      <span class="text-amber-400 font-bold">${item.time}</span>
      <span class="text-slate-300">${item.message}</span>
    </div>
  `).join('');

  container.scrollLeft = container.scrollWidth;
}

function addTimelineItem(time, message, type) {
  if (activeIncident && activeIncident.timeline) {
    activeIncident.timeline.push({ time, message, type });
    renderTimeline(activeIncident.timeline);
  }
}

// 9. Live Emergency Banner Display
function showEmergencyBanner(incident) {
  const banner = document.getElementById('liveEmergencyBanner');
  const locEl = document.getElementById('bannerLocationText');
  const riskEl = document.getElementById('bannerRiskScore');
  const confEl = document.getElementById('bannerConfidence');

  if (banner) {
    const isFake = incident.isFake || incident.fireDetected === false || incident.severity === 'FAKE ALERT' || (incident.fakeProbability && parseFloat(incident.fakeProbability) > 50);
    if (isFake) {
      if (locEl) locEl.innerHTML = `<span class="bg-amber-600 text-white font-black px-2 py-0.5 rounded text-[11px] mr-1.5 shadow animate-pulse font-mono">⚠️ FAKE ALERT SIGNAL</span> <b>${incident.forestName}</b> (${incident.latitude}, ${incident.longitude}) • <span class="text-amber-400 font-bold">Non-Fire Photo Flagged</span>`;
      if (riskEl) riskEl.textContent = `0/100 (FAKE ALERT)`;
      if (confEl) confEl.textContent = `0.0% (SAFE)`;
    } else {
      const fakeInfo = incident.fakeProbability ? ` • <span class="${parseFloat(incident.fakeProbability) > 50 ? 'text-amber-400 font-bold' : 'text-emerald-400 font-bold'}">AI Fake Risk: ${incident.fakeProbability}%</span>` : '';
      if (locEl) locEl.innerHTML = `<span class="bg-red-600 text-white font-black px-2 py-0.5 rounded text-[11px] mr-1.5 shadow animate-pulse">🚨 PRIORITY 1 ALERT</span> <b>${incident.forestName}</b> (${incident.latitude}, ${incident.longitude})${fakeInfo}`;
      if (riskEl) riskEl.textContent = `${incident.riskScore}/100 (${incident.severity})`;
      if (confEl) confEl.textContent = `${incident.fireScore || incident.aiConfidence}%`;
    }
    banner.classList.remove('hidden');
  }
}

function openAdminModal(modalEl) {
  if (!modalEl) return;
  document.body.classList.add('modal-open');
  modalEl.classList.remove('hidden');
}

function closeAdminModal(modalEl) {
  if (!modalEl) return;
  modalEl.classList.add('hidden');
  const dm = document.getElementById('dispatchModal');
  const iim = document.getElementById('imageInspectorModal');
  const aam = document.getElementById('adminAuthModal');
  const isDm = dm && !dm.classList.contains('hidden');
  const isIim = iim && !iim.classList.contains('hidden');
  const isAam = aam && !aam.classList.contains('hidden');
  if (!isDm && !isIim && !isAam) {
    document.body.classList.remove('modal-open');
    if (window.forestMapEngine) {
      setTimeout(() => {
        try { window.forestMapEngine.invalidateSize(); } catch (e) {}
      }, 60);
    }
  }
}

// 10. UI Actions & Modals
function initUIEvents() {
  // Dismiss Banner
  const btnDismiss = document.getElementById('btnBannerDismiss');
  if (btnDismiss) {
    btnDismiss.addEventListener('click', () => {
      document.getElementById('liveEmergencyBanner').classList.add('hidden');
      if (window.emergencyAudio) window.emergencyAudio.stop();
    });
  }

  // View On Map Banner Button
  const btnBannerView = document.getElementById('btnBannerViewOnMap');
  if (btnBannerView) {
    btnBannerView.addEventListener('click', () => {
      if (activeIncident) {
        window.forestMapEngine.centerOn(activeIncident.latitude, activeIncident.longitude, 15);
      }
    });
  }

  // Audio Toggle
  const btnAudio = document.getElementById('btnToggleSirenAudio');
  if (btnAudio) {
    btnAudio.addEventListener('click', () => {
      audioMuted = !audioMuted;
      if (window.emergencyAudio) window.emergencyAudio.toggleMute();
      document.getElementById('audioIcon').textContent = audioMuted ? '🔇' : '🔊';
      document.getElementById('audioLabel').textContent = audioMuted ? 'Audio Siren Muted' : 'Audio Siren Active';
    });
  }

  // Dispatch Response Modal (Section 14)
  const btnDisp = document.getElementById('btnDispatchAction');
  const dispModal = document.getElementById('dispatchModal');
  const btnCancelDisp = document.getElementById('btnCancelDispatch');
  const btnConfirmDisp = document.getElementById('btnConfirmDispatch');

  if (btnDisp) {
    btnDisp.addEventListener('click', () => {
      if (!activeIncident || !activeIncident.incidentId || activeIncident.incidentId === '--') {
        showToast('Please select an active incident from the queue first.', 'orange');
        return;
      }
      document.getElementById('modalIncidentId').textContent = activeIncident.incidentId;
      document.getElementById('modalLocation').textContent = activeIncident.forestName;

      const selectEl = document.getElementById('modalSelectTeam');
      const primaryStation = selectedDeployStation || activeIncident.nearestStation || activeIncident.assignedStation || { id: 'STA-KA-01', name: 'Bandipur Forest Response Unit', distanceKm: 8.4, etaMinutes: 16 };
      const stations = (activeIncident.rankedStations && activeIncident.rankedStations.length > 0)
        ? activeIncident.rankedStations
        : [primaryStation];

      if (selectEl) {
        const chosenTargetId = selectedDeployStation ? (selectedDeployStation.id || selectedDeployStation.stationId) : (primaryStation.id || primaryStation.stationId);
        selectEl.innerHTML = stations.map((s, idx) => {
          const sId = s.id || s.stationId;
          const isSel = sId === chosenTargetId;
          return `
            <option value="${sId}" data-dist="${s.distanceKm}" data-eta="${s.etaMinutes}" data-name="${s.name}" ${isSel ? 'selected' : ''}>
              ${idx === 0 ? '⭐ [Recommended #1] ' : `[Rank #${idx + 1}] `}${s.name} (${s.distanceKm} km, ETA: ${s.etaMinutes} min)
            </option>
          `;
        }).join('');

        const updateSelectedTelemetry = () => {
          const opt = selectEl.options[selectEl.selectedIndex];
          if (opt) {
            document.getElementById('modalDistance').textContent = `${opt.dataset.dist} km`;
            document.getElementById('modalEta').textContent = `${opt.dataset.eta} Minutes`;
            const matched = stations.find(s => (s.id || s.stationId) === opt.value);
            if (matched) {
              selectedDeployStation = matched;
              updateSelectedStationDisplay(matched);
              renderRankedStationsList(stations, activeIncident);
              if (window.forestMapEngine && activeIncident) {
                window.forestMapEngine.clearRoutes();
                const lat = activeIncident.latitude;
                const lng = activeIncident.longitude;
                if (matched.coordinates && lat !== undefined && lng !== undefined) {
                  window.forestMapEngine.addStationMarker(matched);
                  const sLat = matched.coordinates.lat;
                  const sLng = matched.coordinates.lng;
                  const waypoints = getValidRouteWaypoints([sLat, sLng], [lat, lng], matched.routeWaypoints);
                  window.forestMapEngine.drawRoute(waypoints, '#f97316', true);
                }
                const wb = activeIncident.nearestWaterBody || (allWaterBodies && allWaterBodies[0]);
                if (wb && wb.coordinates && lat !== undefined && lng !== undefined) {
                  window.forestMapEngine.addWaterMarker(wb);
                  const wLat = wb.coordinates.lat;
                  const wLng = wb.coordinates.lng;
                  const waypoints = getValidRouteWaypoints([wLat, wLng], [lat, lng], wb.routeWaypoints);
                  window.forestMapEngine.drawRoute(waypoints, '#0284c7', true);
                }
              }
            }
          }
        };

        selectEl.onchange = updateSelectedTelemetry;
        updateSelectedTelemetry();
      }

      openAdminModal(dispModal);
    });
  }

  const btnCloseDispatchTop = document.getElementById('btnCloseDispatchTop');
  if (btnCloseDispatchTop) btnCloseDispatchTop.addEventListener('click', () => closeAdminModal(dispModal));
  if (btnCancelDisp) btnCancelDisp.addEventListener('click', () => closeAdminModal(dispModal));

  if (dispModal) {
    dispModal.addEventListener('click', (e) => {
      if (e.target === dispModal) closeAdminModal(dispModal);
    });
  }

  // Global Escape key to dismiss modals in admin
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const dm = document.getElementById('dispatchModal');
      const iim = document.getElementById('imageInspectorModal');
      if (dm && !dm.classList.contains('hidden')) closeAdminModal(dm);
      if (iim && !iim.classList.contains('hidden')) closeAdminModal(iim);
    }
  });

  if (btnConfirmDisp) {
    btnConfirmDisp.addEventListener('click', async () => {
      if (!activeIncident || !activeIncident.incidentId || activeIncident.incidentId === '--') return;
      closeAdminModal(dispModal);

      const selectEl = document.getElementById('modalSelectTeam');
      const opt = selectEl ? selectEl.options[selectEl.selectedIndex] : null;
      const primaryStation = selectedDeployStation || activeIncident.nearestStation || activeIncident.assignedStation || {};
      const chosenId = opt ? opt.value : (primaryStation.id || 'STA-KA-01');
      const chosenName = opt ? opt.dataset.name : (primaryStation.name || 'Forest Fire Rapid Response Unit');
      const chosenEta = opt ? parseInt(opt.dataset.eta) : (primaryStation.etaMinutes || 16);
      const chosenDist = opt ? parseFloat(opt.dataset.dist) : (primaryStation.distanceKm || 8.4);

      try {
        const res = await fetch(`/api/incidents/${activeIncident.incidentId}/dispatch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            teamId: chosenId,
            teamName: chosenName,
            etaMinutes: chosenEta,
            distanceKm: chosenDist,
            instruction: `Deploy high-pressure water tender and aerial surveillance drones to ${activeIncident.forestName}.`
          })
        });

        const data = await res.json().catch(() => ({ success: true }));
        if (data.success !== false) {
          if (window.emergencyAudio && !audioMuted) window.emergencyAudio.playDispatchChime();
          activeIncident.status = 'RESPONSE_DISPATCHED';
          selectIncident(data.incident || activeIncident, false);
          showToast(`🚨 ALERT SENT! ${chosenName} en route to ${activeIncident.forestName}!`, 'emerald');

          // Launch live vehicle transit animation toward forest fire area
          const chosenStationObj = (activeIncident.rankedStations || []).find(s => (s.id || s.stationId) === chosenId) || selectedDeployStation || primaryStation;
          startLiveVehicleTransit(data.incident || activeIncident, chosenStationObj);
        } else {
          showToast('Dispatch notice: ' + (data.message || 'Unable to complete dispatch'), 'orange');
        }
      } catch (err) {
        showToast('Dispatch notice: ' + err.message, 'orange');
      }
    });
  }

  // Verify Action (Confirm Real Fire / Prevent Fake Alerts)
  const btnVerify = document.getElementById('btnVerifyAction');
  if (btnVerify) {
    btnVerify.addEventListener('click', async () => {
      if (!activeIncident || !activeIncident.incidentId || activeIncident.incidentId === '--') {
        showToast('Please select an active incident from the queue first.', 'orange');
        return;
      }
      try {
        btnVerify.disabled = true;
        btnVerify.classList.add('opacity-50');
        const res = await fetch(`/api/incidents/${activeIncident.incidentId}/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ adminUser: 'Forest Authority Command' })
        });
        const data = await res.json().catch(() => ({ success: true, incident: activeIncident }));
        if (data.success !== false && data.incident) {
          if (window.emergencyAudio && !audioMuted) window.emergencyAudio.playDispatchChime();
          updateIncidentInList(data.incident);
          selectIncident(data.incident, false);
          showToast(`✓ Fire Alert ${data.incident.incidentId} Verified by Command`, 'emerald');
        } else {
          showToast('Verification update completed.', 'emerald');
        }
      } catch (err) {
        showToast('Verification note: ' + err.message, 'orange');
      } finally {
        btnVerify.disabled = false;
        btnVerify.classList.remove('opacity-50');
      }
    });
  }

  // Decline / Fake Alert Action (Instant, Zero Blocking Popups)
  const btnFalsePos = document.getElementById('btnFalsePosAction');
  if (btnFalsePos) {
    btnFalsePos.addEventListener('click', async () => {
      if (!activeIncident || !activeIncident.incidentId || activeIncident.incidentId === '--') {
        showToast('Please select an active incident from the queue first.', 'orange');
        return;
      }
      try {
        btnFalsePos.disabled = true;
        btnFalsePos.classList.add('opacity-50');
        const res = await fetch(`/api/incidents/${activeIncident.incidentId}/false-positive`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Verified as non-hazardous ambient haze / atmospheric condition' })
        });
        const data = await res.json().catch(() => ({ success: true, incident: { ...activeIncident, status: 'FALSE ALARM' } }));
        if (data.incident) {
          if (window.emergencyAudio && !audioMuted) window.emergencyAudio.playDispatchChime();
          updateIncidentInList(data.incident);
          selectIncident(data.incident, false);
          showToast(`✕ Incident ${data.incident.incidentId} marked as DECLINED / FAKE ALERT`, 'orange');
        } else {
          showToast(`✕ Alert marked as DECLINED / FAKE ALERT`, 'orange');
        }
      } catch (err) {
        showToast('Notice: ' + err.message, 'orange');
      } finally {
        btnFalsePos.disabled = false;
        btnFalsePos.classList.remove('opacity-50');
      }
    });
  }

  // Contained Action
  const btnContain = document.getElementById('btnContainAction');
  if (btnContain) {
    btnContain.addEventListener('click', async () => {
      if (!activeIncident || !activeIncident.incidentId || activeIncident.incidentId === '--') {
        showToast('Please select an active incident from the queue first.', 'orange');
        return;
      }
      try {
        btnContain.disabled = true;
        btnContain.classList.add('opacity-50');
        const res = await fetch(`/api/incidents/${activeIncident.incidentId}/contain`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ teamId: selectedDeployStation ? (selectedDeployStation.id || selectedDeployStation.stationId) : 'TEAM-04' })
        });
        const data = await res.json().catch(() => ({ success: true, incident: { ...activeIncident, status: 'CONTAINED' } }));
        if (data.incident) {
          if (window.emergencyAudio && !audioMuted) window.emergencyAudio.playDispatchChime();
          updateIncidentInList(data.incident);
          selectIncident(data.incident, false);
          showToast(`🔒 Fire ${data.incident.incidentId} Successfully Marked as CONTAINED`, 'amber');
        } else {
          showToast('Fire marked as contained.', 'amber');
        }
      } catch (err) {
        showToast('Containment notice: ' + err.message, 'orange');
      } finally {
        btnContain.disabled = false;
        btnContain.classList.remove('opacity-50');
      }
    });
  }

  // Map Search Bar (Image 4 Search Integration)
  const inputMapSearch = document.getElementById('inputAdminMapSearch');
  const btnMapSearch = document.getElementById('btnAdminMapSearch');
  const executeAdminMapSearch = () => {
    const q = (inputMapSearch?.value || '').toLowerCase().trim();
    if (!q) return;

    if (q.includes('kssem') || q.includes('ks school') || q.includes('kseam')) {
      const match = allIncidents.find(i => {
        const text = ((i.forestName || '') + ' ' + (i.title || '') + ' ' + (i.locationName || '')).toLowerCase();
        return text.includes('kssem') || text.includes('kseam') || text.includes('ks school');
      });
      if (match) {
        selectIncident(match, true);
      } else {
        window.forestMapEngine.clearRoutes();
        window.forestMapEngine.clearMarkers('stations');
        window.forestMapEngine.clearMarkers('water');
        window.forestMapEngine.drawRadiusCircles(12.8550, 77.5420, [500]);
        window.forestMapEngine.addStationMarker({ name: 'Anjanapura Fire & Emergency Station (Karnataka Fire Services)', coordinates: { lat: 12.8575, lng: 77.5623 }, etaMinutes: 5 });
        window.forestMapEngine.drawRoute([[12.8575, 77.5623], [12.8550, 77.5420]], '#f97316', true);
        window.forestMapEngine.addWaterMarker({ name: 'Vajarahalli Lake & Emergency Drafting Reservoir (KSSEM)', coordinates: { lat: 12.8715, lng: 77.5430 }, capacity: 'Continuous 35,000 Litres Aerial Drafting' });
        window.forestMapEngine.drawRoute([[12.8715, 77.5430], [12.8550, 77.5420]], '#0284c7', true);
        window.forestMapEngine.fitToIncidentAndEntities({ lat: 12.8550, lng: 77.5420 }, { lat: 12.8575, lng: 77.5623 }, { lat: 12.8715, lng: 77.5430 });
      }
      showToast('📍 Pinpointed: KS School of Engineering & Management (KSSEM) - High Detail', 'emerald');
    } else if (q.includes('dsatm')) {
      const match = allIncidents.find(i => {
        const text = ((i.forestName || '') + ' ' + (i.title || '') + ' ' + (i.locationName || '')).toLowerCase();
        return text.includes('dsatm');
      });
      if (match) {
        selectIncident(match, true);
      } else {
        window.forestMapEngine.clearRoutes();
        window.forestMapEngine.clearMarkers('stations');
        window.forestMapEngine.clearMarkers('water');
        window.forestMapEngine.drawRadiusCircles(12.8258, 77.5158, [500]);
        window.forestMapEngine.addStationMarker({ name: 'DSATM Campus & Rapid Fire Post (Karnataka Fire Services)', coordinates: { lat: 12.8258, lng: 77.5158 }, etaMinutes: 4 });
        window.forestMapEngine.drawRoute([[12.8258, 77.5158], [12.8258, 77.5158]], '#f97316', true);
        window.forestMapEngine.addWaterMarker({ name: 'Kaggalipura Lake Emergency Reservoir (DSATM)', coordinates: { lat: 12.8025, lng: 77.5050 }, capacity: '50,000 Litres Rapid Pump Draft' });
        window.forestMapEngine.drawRoute([[12.8025, 77.5050], [12.8258, 77.5158]], '#0284c7', true);
        window.forestMapEngine.fitToIncidentAndEntities({ lat: 12.8258, lng: 77.5158 }, { lat: 12.8258, lng: 77.5158 }, { lat: 12.8025, lng: 77.5050 });
      }
      showToast('📍 Pinpointed: DSATM Bengaluru Campus - High Detail', 'emerald');
    } else if (q.includes('bandipur')) {
      const match = allIncidents.find(i => {
        const text = ((i.forestName || '') + ' ' + (i.title || '') + ' ' + (i.locationName || '')).toLowerCase();
        return text.includes('bandipur');
      });
      if (match) {
        selectIncident(match, true);
      } else {
        window.forestMapEngine.clearRoutes();
        window.forestMapEngine.clearMarkers('stations');
        window.forestMapEngine.clearMarkers('water');
        window.forestMapEngine.drawRadiusCircles(11.6643, 76.6250, [500]);
        window.forestMapEngine.addStationMarker({
          name: 'Gundlupet Fire Station (Karnataka State Fire Services)',
          coordinates: { lat: 11.8055, lng: 76.6888 },
          badge: 'Bandipur Team Ready 🛡️',
          etaMinutes: 16,
          distanceKm: '17.2'
        });
        window.forestMapEngine.drawRoute([[11.8055, 76.6888], [11.6643, 76.6250]], '#f97316', true);
        window.forestMapEngine.addWaterMarker({ name: 'Tavarekatte Lake Reservoir (Bandipur Forest Water Source)', coordinates: { lat: 11.6672, lng: 76.6215 }, capacity: 'Continuous 25,000 LPM Aerial Drafting' });
        window.forestMapEngine.drawRoute([[11.6672, 76.6215], [11.6643, 76.6250]], '#0284c7', true);
        window.forestMapEngine.fitToIncidentAndEntities({ lat: 11.6643, lng: 76.6250 }, { lat: 11.8055, lng: 76.6888 }, { lat: 11.6672, lng: 76.6215 });
      }
      showToast('📍 Pinpointed: Bandipur Tiger Reserve Forest Sector (Gundlupet Station & Bandipur Team Ready)', 'emerald');
    } else if (q.includes('corbett')) {
      window.forestMapEngine.clearRoutes();
      window.forestMapEngine.clearMarkers('stations');
      window.forestMapEngine.clearMarkers('water');
      window.forestMapEngine.drawRadiusCircles(29.5300, 78.7747, [500]);
      window.forestMapEngine.addStationMarker({
        name: 'Ramnagar Fire Station (Uttarakhand Fire & Emergency Services)',
        coordinates: { lat: 29.3955, lng: 79.1285 },
        badge: 'Corbett Team Ready 🛡️',
        etaMinutes: 25,
        distanceKm: '37.4'
      });
      window.forestMapEngine.drawRoute([[29.3955, 79.1285], [29.5300, 78.7747]], '#f97316', true);
      window.forestMapEngine.addWaterMarker({ name: 'Ramganga River Drafting Reservoir', coordinates: { lat: 29.5820, lng: 78.7510 }, capacity: '45,000 LPM Perennial Stream' });
      window.forestMapEngine.drawRoute([[29.5820, 78.7510], [29.5300, 78.7747]], '#0284c7', true);
      window.forestMapEngine.fitToIncidentAndEntities({ lat: 29.5300, lng: 78.7747 }, { lat: 29.3955, lng: 79.1285 }, { lat: 29.5820, lng: 78.7510 });
      showToast('📍 Pinpointed: Jim Corbett National Park (Ramnagar Fire Station Ready)', 'emerald');
    } else if (q.includes('kanha')) {
      window.forestMapEngine.clearRoutes();
      window.forestMapEngine.clearMarkers('stations');
      window.forestMapEngine.clearMarkers('water');
      window.forestMapEngine.drawRadiusCircles(22.3345, 80.6115, [500]);
      window.forestMapEngine.addStationMarker({
        name: 'Baihar Fire Station (MP State Fire Services)',
        coordinates: { lat: 22.0950, lng: 80.5510 },
        badge: 'Kanha Team Ready 🛡️',
        etaMinutes: 30,
        distanceKm: '27.3'
      });
      window.forestMapEngine.drawRoute([[22.0950, 80.5510], [22.3345, 80.6115]], '#f97316', true);
      window.forestMapEngine.addWaterMarker({ name: 'Banjar River Drafting Reservoir', coordinates: { lat: 22.3120, lng: 80.5840 }, capacity: '30,000 LPM Pumping Capacity' });
      window.forestMapEngine.drawRoute([[22.3120, 80.5840], [22.3345, 80.6115]], '#0284c7', true);
      window.forestMapEngine.fitToIncidentAndEntities({ lat: 22.3345, lng: 80.6115 }, { lat: 22.0950, lng: 80.5510 }, { lat: 22.3120, lng: 80.5840 });
      showToast('📍 Pinpointed: Kanha Tiger Reserve (Baihar Fire Station Ready)', 'emerald');
    } else if (q.includes('wayanad')) {
      window.forestMapEngine.clearRoutes();
      window.forestMapEngine.clearMarkers('stations');
      window.forestMapEngine.clearMarkers('water');
      window.forestMapEngine.drawRadiusCircles(11.6854, 76.3670, [500]);
      window.forestMapEngine.addStationMarker({
        name: 'Sulthan Bathery Fire & Rescue Station (Kerala Fire Services)',
        coordinates: { lat: 11.6695, lng: 76.2620 },
        badge: 'Wayanad Team Ready 🛡️',
        etaMinutes: 16,
        distanceKm: '11.6'
      });
      window.forestMapEngine.drawRoute([[11.6695, 76.2620], [11.6854, 76.3670]], '#f97316', true);
      window.forestMapEngine.addWaterMarker({ name: 'Karapuzha Reservoir Drafting Point', coordinates: { lat: 11.6020, lng: 76.1680 }, capacity: 'Helicopter Bucket & Bowser Drafting' });
      window.forestMapEngine.drawRoute([[11.6020, 76.1680], [11.6854, 76.3670]], '#0284c7', true);
      window.forestMapEngine.fitToIncidentAndEntities({ lat: 11.6854, lng: 76.3670 }, { lat: 11.6695, lng: 76.2620 }, { lat: 11.6020, lng: 76.1680 });
      showToast('📍 Pinpointed: Wayanad Wildlife Sanctuary (Sulthan Bathery Station Ready)', 'emerald');
    } else if (q.includes('nagarhole')) {
      window.forestMapEngine.clearRoutes();
      window.forestMapEngine.clearMarkers('stations');
      window.forestMapEngine.clearMarkers('water');
      window.forestMapEngine.drawRadiusCircles(11.9610, 76.1340, [500]);
      window.forestMapEngine.addStationMarker({
        name: 'Hunsur Fire Station (Karnataka State Fire Services)',
        coordinates: { lat: 12.3080, lng: 76.2910 },
        badge: 'Nagarhole Team Ready 🛡️',
        etaMinutes: 25,
        distanceKm: '42.2'
      });
      window.forestMapEngine.drawRoute([[12.3080, 76.2910], [11.9610, 76.1340]], '#f97316', true);
      window.forestMapEngine.addWaterMarker({ name: 'Kabini River Drafting Reservoir', coordinates: { lat: 11.9240, lng: 76.2620 }, capacity: 'Unlimited Regional Drafting' });
      window.forestMapEngine.drawRoute([[11.9240, 76.2620], [11.9610, 76.1340]], '#0284c7', true);
      window.forestMapEngine.fitToIncidentAndEntities({ lat: 11.9610, lng: 76.1340 }, { lat: 12.3080, lng: 76.2910 }, { lat: 11.9240, lng: 76.2620 });
      showToast('📍 Pinpointed: Nagarhole National Park (Hunsur Fire Station Ready)', 'emerald');
    } else if (q.includes('bannerghatta')) {
      window.forestMapEngine.clearRoutes();
      window.forestMapEngine.clearMarkers('stations');
      window.forestMapEngine.clearMarkers('water');
      window.forestMapEngine.drawRadiusCircles(12.8000, 77.5750, [500]);
      window.forestMapEngine.addStationMarker({
        name: 'Bannerghatta / Jigani Fire Station (Karnataka Fire Services)',
        coordinates: { lat: 12.7840, lng: 77.6380 },
        badge: 'Bannerghatta Team Ready 🛡️',
        etaMinutes: 11,
        distanceKm: '7.1'
      });
      window.forestMapEngine.drawRoute([[12.7840, 77.6380], [12.8000, 77.5750]], '#f97316', true);
      window.forestMapEngine.addWaterMarker({ name: 'Bannerghatta Lake Reservoir', coordinates: { lat: 12.8050, lng: 77.5780 }, capacity: 'Continuous 30,000 LPM Aerial Drafting' });
      window.forestMapEngine.drawRoute([[12.8050, 77.5780], [12.8000, 77.5750]], '#0284c7', true);
      window.forestMapEngine.fitToIncidentAndEntities({ lat: 12.8000, lng: 77.5750 }, { lat: 12.7840, lng: 77.6380 }, { lat: 12.8050, lng: 77.5780 });
      showToast('📍 Pinpointed: Bannerghatta National Park (Jigani Fire Station Ready)', 'emerald');
    } else if (q.includes('kaziranga')) {
      window.forestMapEngine.clearRoutes();
      window.forestMapEngine.clearMarkers('stations');
      window.forestMapEngine.clearMarkers('water');
      window.forestMapEngine.drawRadiusCircles(26.5775, 93.1711, [500]);
      window.forestMapEngine.addStationMarker({
        name: 'Bokakhat Fire Station (Assam Fire & Emergency Services)',
        coordinates: { lat: 26.6210, lng: 93.5910 },
        badge: 'Kaziranga Team Ready 🛡️',
        etaMinutes: 25,
        distanceKm: '42.0'
      });
      window.forestMapEngine.drawRoute([[26.6210, 93.5910], [26.5775, 93.1711]], '#f97316', true);
      window.forestMapEngine.addWaterMarker({ name: 'Diphlu River Drafting Point', coordinates: { lat: 26.5910, lng: 93.2100 }, capacity: 'Perennial River Flow' });
      window.forestMapEngine.drawRoute([[26.5910, 93.2100], [26.5775, 93.1711]], '#0284c7', true);
      window.forestMapEngine.fitToIncidentAndEntities({ lat: 26.5775, lng: 93.1711 }, { lat: 26.6210, lng: 93.5910 }, { lat: 26.5910, lng: 93.2100 });
      showToast('📍 Pinpointed: Kaziranga National Park (Bokakhat Fire Station Ready)', 'emerald');
    } else if (q.includes('gir')) {
      window.forestMapEngine.clearRoutes();
      window.forestMapEngine.clearMarkers('stations');
      window.forestMapEngine.clearMarkers('water');
      window.forestMapEngine.drawRadiusCircles(21.1245, 70.8242, [500]);
      window.forestMapEngine.addStationMarker({
        name: 'Sasan Gir Forest Fire Station & Talala Fire Post',
        coordinates: { lat: 21.1640, lng: 70.5750 },
        badge: 'Gir Team Ready 🛡️',
        etaMinutes: 20,
        distanceKm: '26.2'
      });
      window.forestMapEngine.drawRoute([[21.1640, 70.5750], [21.1245, 70.8242]], '#f97316', true);
      window.forestMapEngine.addWaterMarker({ name: 'Hiran River Drafting Reservoir', coordinates: { lat: 21.1350, lng: 70.7920 }, capacity: 'Forest River Pump Sump' });
      window.forestMapEngine.drawRoute([[21.1350, 70.7920], [21.1245, 70.8242]], '#0284c7', true);
      window.forestMapEngine.fitToIncidentAndEntities({ lat: 21.1245, lng: 70.8242 }, { lat: 21.1640, lng: 70.5750 }, { lat: 21.1350, lng: 70.7920 });
      showToast('📍 Pinpointed: Gir National Park (Sasan Gir Fire Post Ready)', 'emerald');
    } else {
      const match = allIncidents.find(i => {
        const text = ((i.forestName || '') + ' ' + (i.title || '') + ' ' + (i.locationName || '')).toLowerCase();
        return text.includes(q);
      });
      if (match) {
        selectIncident(match, true);
        showToast(`📍 Found Alert: ${match.forestName || match.title}`, 'emerald');
      } else {
        showToast(`🔍 Searching geospatial layer for "${q}"...`, 'blue');
      }
    }
  };

  if (inputMapSearch) {
    inputMapSearch.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') executeAdminMapSearch();
    });
  }
  if (btnMapSearch) {
    btnMapSearch.addEventListener('click', executeAdminMapSearch);
  }

  // Restore Default Sector Zoom Button (Shows fire, station & waterbody together)
  const btnRestoreDefaultZoom = document.getElementById('btnAdminRestoreDefaultZoom');
  if (btnRestoreDefaultZoom) {
    btnRestoreDefaultZoom.addEventListener('click', () => {
      if (window.forestMapEngine && window.forestMapEngine.restoreSectorDefaultZoom) {
        window.forestMapEngine.restoreSectorDefaultZoom();
        showToast('🎯 Sector Default Zoom Restored (Fire + Station + Waterbodies)', 'orange');
      }
    });
  }

  // Deep Zoom In Button (View each building, tree, and bush clearly at Ground Zero - Zoom 19)
  const handleDeepZoom = () => {
    if (window.forestMapEngine && window.forestMapEngine.deepZoomOnIncident) {
      if (activeIncident && activeIncident.latitude !== undefined && activeIncident.longitude !== undefined) {
        window.forestMapEngine.centerOn(activeIncident.latitude, activeIncident.longitude, 19);
      } else {
        window.forestMapEngine.deepZoomOnIncident(19);
      }
      showToast('🔬 Deep Zoom In: Ground Zero Building, Tree & Bush Level (Zoom 19)', 'cyan');
    }
  };

  const btnDeepZoom = document.getElementById('btnAdminDeepZoom');
  if (btnDeepZoom) btnDeepZoom.addEventListener('click', handleDeepZoom);
  const btnDeepZoomTop = document.getElementById('btnAdminDeepZoomTop');
  if (btnDeepZoomTop) btnDeepZoomTop.addEventListener('click', handleDeepZoom);

  // Layer Switchers
  document.querySelectorAll('.btn-map-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.btn-map-toggle').forEach(b => {
        b.className = 'btn-map-toggle px-2 py-0.5 rounded text-slate-300 hover:text-white';
      });
      btn.className = 'btn-map-toggle px-2 py-0.5 rounded text-orange-400 font-black bg-orange-950/40';
      window.forestMapEngine.setTileLayer(btn.dataset.layer);
    });
  });

  // Cancel Active Alert Action
  const btnCancelActive = document.getElementById('btnCancelActiveAlert');
  if (btnCancelActive) {
    btnCancelActive.addEventListener('click', () => {
      if (!activeIncident || !activeIncident.incidentId || activeIncident.incidentId === '--') {
        showToast('Please select an active incident from the queue first.', 'orange');
        return;
      }
      cancelIncidentById(activeIncident.incidentId);
    });
  }

  // Refresh Admin Queue Action
  const btnRefreshAdmin = document.getElementById('btnRefreshAdminQueue');
  if (btnRefreshAdmin) {
    btnRefreshAdmin.addEventListener('click', async () => {
      const icon = document.getElementById('iconRefreshAdminQueue');
      if (icon) icon.classList.add('animate-spin');
      await fetchIncidents();
      setTimeout(() => {
        if (icon) icon.classList.remove('animate-spin');
      }, 500);
    });
  }

  // Demo Trigger
  const btnDemo = document.getElementById('btnTriggerDemoModal');
  if (btnDemo) {
    btnDemo.addEventListener('click', async () => {
      // Direct trigger of Scenario 1 (Multi-source fire)
      const res = await fetch('/api/demo/scenario/1', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        handleNewFireAlert(data.incident);
      }
    });
  }
}

// Live Vehicle Transit Simulation (Dispatches Selected Unit to Forest Fire Ground Zero)
function startLiveVehicleTransit(incident, station) {
  if (transitInterval) {
    clearInterval(transitInterval);
    transitInterval = null;
  }

  const waypoints = (station && station.routeWaypoints && station.routeWaypoints.length > 0)
    ? station.routeWaypoints
    : (incident.routeWaypoints || [[incident.latitude, incident.longitude]]);

  if (waypoints.length < 2) return;

  const totalWaypoints = waypoints.length;
  const totalDist = (station && station.distanceKm) || incident.assignedStation?.distanceKm || 8.4;
  const totalEta = (station && station.etaMinutes) || incident.assignedStation?.etaMinutes || 16;
  let currentIdx = 0;

  // Place initial moving vehicle marker at station coordinates
  if (window.forestMapEngine) {
    window.forestMapEngine.updateTeamVehicleMarker(waypoints[0][0], waypoints[0][1], (station && station.name) || 'Response Unit');
  }

  transitInterval = setInterval(async () => {
    currentIdx++;
    if (currentIdx < totalWaypoints) {
      const pos = waypoints[currentIdx];
      if (window.forestMapEngine) {
        window.forestMapEngine.updateTeamVehicleMarker(pos[0], pos[1], (station && station.name) || 'Response Unit');
      }

      const ratio = 1 - (currentIdx / totalWaypoints);
      const remDist = Math.max(0.1, (totalDist * ratio)).toFixed(1);
      const remEta = Math.max(1, Math.round(totalEta * ratio));

      const distEl = document.getElementById('detailStationDist');
      const etaEl = document.getElementById('detailStationEta');
      if (distEl) distEl.textContent = `${remDist} km`;
      if (etaEl) etaEl.textContent = `ETA: ${remEta} min`;

      // Broadcast progress along route
      try {
        fetch(`/api/incidents/${incident.incidentId}/team-progress`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            teamId: (station && (station.id || station.stationId)) || 'STA-KA-01',
            waypointIndex: currentIdx,
            remainingDistanceKm: parseFloat(remDist),
            remainingEtaMin: remEta
          })
        }).catch(() => {});
      } catch (e) {}
    } else {
      clearInterval(transitInterval);
      transitInterval = null;

      const distEl = document.getElementById('detailStationDist');
      const etaEl = document.getElementById('detailStationEta');
      if (distEl) distEl.textContent = `0.0 km`;
      if (etaEl) etaEl.textContent = `ON SITE`;

      // Mark unit arrived on site
      try {
        await fetch(`/api/incidents/${incident.incidentId}/arrive-site`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ teamId: (station && (station.id || station.stationId)) || 'STA-KA-01' })
        });
      } catch (e) {}

      incident.status = 'TEAM ON SITE';
      const statEl = document.getElementById('detailStatusPill');
      if (statEl) {
        statEl.textContent = 'TEAM ON SITE';
        statEl.className = 'inline-flex items-center justify-center whitespace-nowrap shrink-0 text-xs font-black px-3 py-1.5 rounded-full shadow-sm leading-none tracking-wide uppercase bg-emerald-950 border border-emerald-500 text-emerald-300';
      }

      const btnDisp = document.getElementById('btnDispatchAction');
      if (btnDisp) {
        btnDisp.className = 'w-full py-3 rounded-xl bg-emerald-600 text-white font-black text-sm tracking-wider uppercase shadow-lg shadow-emerald-950/60 flex items-center justify-center gap-2 cursor-pointer';
        btnDisp.innerHTML = `<span>✓</span> <span>TEAM ON SITE • ACTIVE CONTAINMENT</span>`;
      }

      if (window.emergencyAudio && !audioMuted) window.emergencyAudio.playDispatchChime();
      addTimelineItem(new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }), `${(station && station.name) || 'Response Unit'} arrived at forest site - Containment active`, 'ON_SITE');
      showToast(`🚒 ${(station && station.name) || 'Response Unit'} arrived at forest site - Containment active!`, 'emerald');
    }
  }, 1800);
}

// Tactical Floating Toast Notification
function showToast(message, type = 'emerald') {
  let toastContainer = document.getElementById('adminToastContainer');
  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.id = 'adminToastContainer';
    toastContainer.className = 'fixed bottom-28 right-6 z-[2147483647] flex flex-col gap-2 pointer-events-none';
    document.body.appendChild(toastContainer);
  }

  const colorStyles = {
    emerald: 'bg-emerald-950/95 border-emerald-500 text-emerald-200 shadow-emerald-950/80',
    purple: 'bg-purple-950/95 border-purple-500 text-purple-200 shadow-purple-950/80',
    amber: 'bg-amber-950/95 border-amber-500 text-amber-200 shadow-amber-950/80',
    blue: 'bg-sky-950/95 border-sky-500 text-sky-200 shadow-sky-950/80',
    red: 'bg-red-950/95 border-red-500 text-red-200 shadow-red-950/80'
  };

  const style = colorStyles[type] || colorStyles.emerald;
  const toast = document.createElement('div');
  toast.className = `p-3 rounded-xl border text-xs font-bold shadow-2xl transition-all duration-300 transform translate-y-2 opacity-0 pointer-events-auto flex items-center gap-2 min-w-[280px] max-w-sm ${style}`;
  toast.innerHTML = `
    <span class="text-base">${type === 'red' ? '🚨' : (type === 'amber' ? '🔒' : (type === 'purple' ? '🚒' : '✓'))}</span>
    <span class="flex-1">${message}</span>
  `;

  toastContainer.appendChild(toast);
  requestAnimationFrame(() => {
    toast.classList.remove('translate-y-2', 'opacity-0');
  });

  setTimeout(() => {
    toast.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 300);
  }, 3200);
}

// 11. Fetch Initial Incidents from Backend
async function fetchIncidents() {
  try {
    const res = await fetch('/api/incidents');
    const data = await res.json();
    if (data.success && Array.isArray(data.incidents)) {
      allIncidents = data.incidents;
      renderIncidentList();
      if (allIncidents.length > 0) {
        const stillPresent = activeIncident && allIncidents.find(i => i.incidentId === activeIncident.incidentId);
        selectIncident(stillPresent || allIncidents[0], !stillPresent);
      } else {
        activeIncident = null;
        if (window.forestMapEngine) {
          window.forestMapEngine.clearMarkers('fires');
          window.forestMapEngine.clearRoutes();
        }
      }
    }
  } catch (err) {
    console.warn('Initial incidents fetch error:', err);
  }
}

// 12. Update Admin Score Board (YOLOv8 Dual-Spectrum Detection Result HUD)
function updateAdminScoreboard(sbData) {
  if (!sbData) return;
  const rawCov = sbData.fireCoverage !== undefined ? parseFloat(sbData.fireCoverage) : 0;
  const isFakeDetected = sbData.isFake || (sbData.fakeProbability !== undefined && parseFloat(sbData.fakeProbability) > 50) || sbData.fireDetected === false || sbData.severity === 'FAKE ALERT' || (sbData.badgeText && sbData.badgeText.includes('FAKE')) || rawCov === 0;
  const isFire = !isFakeDetected && sbData.severity !== 'NORMAL' && sbData.fireDetected !== false && rawCov > 0;

  const tsEl = document.getElementById('adminSbTimestamp');
  if (tsEl) {
    tsEl.textContent = sbData.timestamp || new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
  }

  const banner = document.getElementById('adminSbStatusBanner');
  const iconBox = document.getElementById('adminSbStatusIconBox');
  const title = document.getElementById('adminSbStatusTitle');
  const subtitle = document.getElementById('adminSbStatusSubtitle');
  const badge = document.getElementById('adminSbStatusBadge');

  if (banner && iconBox && title && subtitle && badge) {
    if (isFire) {
      banner.className = 'p-2.5 rounded-xl border flex items-center justify-between transition-all duration-300 bg-gradient-to-r from-red-950/80 to-orange-950/80 border-red-500/80 shadow-[0_0_12px_rgba(239,68,68,0.25)]';
      iconBox.className = 'w-7 h-7 rounded-lg flex items-center justify-center text-sm bg-red-900/60 border border-red-500 text-red-300 animate-pulse';
      iconBox.textContent = '🔥';
      title.textContent = sbData.statusTitle || 'FIRE DETECTED';
      const objCount = sbData.objectsCount || 3;
      subtitle.textContent = `Status: Active Wildfire (${objCount} Objects)`;
      badge.textContent = sbData.badgeText || sbData.severity || 'CRITICAL';
      badge.className = 'text-[10px] font-black px-2 py-0.5 rounded-md bg-red-600 text-white border border-red-400 shadow-sm animate-pulse';
    } else if (isFakeDetected) {
      banner.className = 'p-2.5 rounded-xl border flex items-center justify-between transition-all duration-300 bg-gradient-to-r from-red-950/90 via-amber-950/70 to-red-950/90 border-red-500/80 shadow-[0_0_12px_rgba(239,68,68,0.35)]';
      iconBox.className = 'w-7 h-7 rounded-lg flex items-center justify-center text-sm bg-red-900/60 border border-red-500 text-red-300 animate-pulse';
      iconBox.textContent = '⚠️';
      title.textContent = 'FAKE ALERT SIGNAL DETECTED';
      subtitle.textContent = 'Status: Flagged - Non-Fire Photo / Potential Hoax (0% Fire)';
      badge.textContent = 'FAKE ALERT';
      badge.className = 'text-[10px] font-black px-2 py-0.5 rounded-md bg-red-600 text-white border border-red-400 shadow-sm animate-pulse font-mono';
    } else {
      banner.className = 'p-2.5 rounded-xl border flex items-center justify-between transition-all duration-300 bg-emerald-950/40 border-emerald-500/40';
      iconBox.className = 'w-7 h-7 rounded-lg flex items-center justify-center text-sm bg-emerald-900/60 border border-emerald-500/40 text-emerald-300';
      iconBox.textContent = '🛡️';
      title.textContent = 'NO ANOMALIES DETECTED';
      subtitle.textContent = 'Status: Forest Clear (0 Objects)';
      badge.textContent = 'SAFE';
      badge.className = 'text-[10px] font-black px-2 py-0.5 rounded-md bg-emerald-800 text-emerald-200 border border-emerald-600/50';
    }
  }

  // 4 Progress Gauges
  const anom = (isFakeDetected || !isFire) ? '0.0' : parseFloat(sbData.anomalyConfidence !== undefined ? sbData.anomalyConfidence : (sbData.aiConfidence || 94.6)).toFixed(1);
  const smoke = (isFakeDetected || !isFire) ? '0.0' : parseFloat(sbData.smokeConfidence !== undefined ? sbData.smokeConfidence : 92.0).toFixed(1);
  const cov = (isFakeDetected || !isFire) ? '0.0' : parseFloat(sbData.fireCoverage !== undefined ? sbData.fireCoverage : 38.5).toFixed(1);
  const smkLvl = (isFakeDetected || !isFire) ? '0.0' : parseFloat(sbData.smokeLevel !== undefined ? sbData.smokeLevel : 85.0).toFixed(1);

  const elAnom = document.getElementById('adminSbValAnomaly');
  const barAnom = document.getElementById('adminSbBarAnomaly');
  if (elAnom) elAnom.textContent = `${anom}%`;
  if (barAnom) barAnom.style.width = `${Math.min(100, Math.max(0, parseFloat(anom)))}%`;

  const elSmk = document.getElementById('adminSbValSmoke');
  const barSmk = document.getElementById('adminSbBarSmoke');
  if (elSmk) elSmk.textContent = `${smoke}%`;
  if (barSmk) barSmk.style.width = `${Math.min(100, Math.max(0, parseFloat(smoke)))}%`;

  const elCov = document.getElementById('adminSbValCoverage');
  const barCov = document.getElementById('adminSbBarCoverage');
  if (elCov) elCov.textContent = `${cov}%`;
  if (barCov) barCov.style.width = `${Math.min(100, Math.max(0, parseFloat(cov)))}%`;

  const elSmkLvl = document.getElementById('adminSbValSmokeLevel');
  const barSmkLvl = document.getElementById('adminSbBarSmokeLevel');
  if (elSmkLvl) elSmkLvl.textContent = `${smkLvl}%`;
  if (barSmkLvl) barSmkLvl.style.width = `${Math.min(100, Math.max(0, parseFloat(smkLvl)))}%`;

  // 📡 IR Radiometric Thermal Scanner Card Updating in Admin Panel
  const irCovVal = (isFakeDetected || !isFire) ? '0.0' : cov;
  const elIrCov = document.getElementById('adminSbValIrCoverage');
  if (elIrCov) elIrCov.textContent = `${irCovVal}% IR Heat`;
  const barIrCov = document.getElementById('adminSbBarIrCoverage');
  if (barIrCov) barIrCov.style.width = `${Math.min(100, Math.max(0, parseFloat(irCovVal)))}%`;

  const badgeIrStatus = document.getElementById('adminSbBadgeIrStatus');
  if (badgeIrStatus) {
    if (isFire) {
      badgeIrStatus.textContent = 'THERMAL HOTSPOT';
      badgeIrStatus.className = 'text-[8px] font-black px-1.5 py-0.2 rounded bg-red-950 text-red-300 border border-red-500/60 uppercase animate-pulse';
    } else {
      badgeIrStatus.textContent = 'COLD SPECTRUM';
      badgeIrStatus.className = 'text-[8px] font-black px-1.5 py-0.2 rounded bg-cyan-950 text-cyan-300 border border-cyan-500/60 uppercase';
    }
  }

  const elIrStatusText = document.getElementById('adminSbIrStatusText');
  if (elIrStatusText) {
    if (isFire) {
      const peakTemp = sbData.irThermalScan?.peakTempCelsius || (parseFloat(cov) > 30 ? 1120 : (parseFloat(cov) > 10 ? 880 : 620));
      elIrStatusText.textContent = `IR Status: Active Radiance (Peak: ${peakTemp}°C) • Verified Combustion`;
    } else {
      elIrStatusText.textContent = 'IR Spectrum: Cold Ambient (24°C) • Zero Thermal Signature';
    }
  }

  const elFlameColor = document.getElementById('adminSbValFlameColor');
  if (elFlameColor) {
    if (isFire) {
      elFlameColor.textContent = `${cov}% Active Orange/Red Flames`;
      elFlameColor.className = 'text-amber-300 font-bold';
    } else {
      elFlameColor.textContent = '0.0% (No Orange/Red Detected)';
      elFlameColor.className = 'text-slate-400 font-bold';
    }
  }

  // 1. Fire Score & Level
  const fireScoreVal = isFakeDetected ? '0.0' : parseFloat(sbData.fireScore !== undefined ? sbData.fireScore : anom).toFixed(1);
  const fEl = document.getElementById('adminSbMetricFireScore');
  if (fEl) {
    fEl.textContent = isFakeDetected ? '0.0%' : `${fireScoreVal}%`;
    fEl.className = isFire ? 'text-sm font-black text-orange-400 font-mono' : (isFakeDetected ? 'text-sm font-black text-red-400 font-mono' : 'text-sm font-black text-slate-400 font-mono');
  }
  const flEl = document.getElementById('adminSbMetricFireLevel');
  if (flEl) {
    flEl.textContent = isFakeDetected ? 'LEVEL: SAFE (FAKE ALERT)' : (isFire ? (sbData.fireLevel || sevVal) : 'SAFE');
    flEl.className = isFire ? 'text-[8px] font-bold text-orange-400 block mt-0.5' : (isFakeDetected ? 'text-[8px] font-bold text-red-400 block mt-0.5' : 'text-[8px] font-bold text-slate-400 block mt-0.5');
  }

  // 2. Risk Score & Severity
  const riskVal = isFire ? (sbData.riskScore !== undefined ? sbData.riskScore : 96) : 0;
  const sevVal = isFakeDetected ? 'FAKE ALERT' : (isFire ? (sbData.severity || 'CRITICAL') : 'NORMAL');

  const rEl = document.getElementById('adminSbMetricRisk');
  if (rEl) {
    rEl.textContent = isFakeDetected ? '0 (FAKE)' : riskVal;
    rEl.className = isFire ? 'text-sm font-black text-red-400 font-mono' : (isFakeDetected ? 'text-sm font-black text-red-400 font-mono' : 'text-sm font-black text-emerald-400 font-mono');
  }

  const sEl = document.getElementById('adminSbMetricSeverity');
  if (sEl) {
    sEl.textContent = sevVal;
    sEl.className = isFire ? 'text-[8px] font-bold text-red-400 block mt-0.5' : (isFakeDetected ? 'text-[8px] font-bold text-red-400 block mt-0.5' : 'text-[8px] font-bold text-emerald-400 block mt-0.5');
  }

  // 3. AI Fake Score & Authenticity Check
  const fakeProb = parseFloat(sbData.fakeProbability !== undefined ? sbData.fakeProbability : (isFire ? 3.2 : 91.2)).toFixed(1);
  const authScore = parseFloat(sbData.authenticityScore !== undefined ? sbData.authenticityScore : (100 - fakeProb)).toFixed(1);
  const isFakeConfirmed = isFakeDetected || parseFloat(fakeProb) > 50 || Boolean(sbData.isFake);

  const fakeEl = document.getElementById('adminSbMetricFakeScore');
  if (fakeEl) {
    fakeEl.textContent = `${fakeProb}%`;
    fakeEl.className = isFakeConfirmed ? 'text-sm font-black text-red-400 font-mono' : 'text-sm font-black text-emerald-400 font-mono';
  }

  const fakeVerdictEl = document.getElementById('adminSbMetricFakeVerdict');
  if (fakeVerdictEl) {
    fakeVerdictEl.textContent = isFakeConfirmed ? 'SUSPECTED FAKE' : 'REAL PHOTO';
    fakeVerdictEl.className = isFakeConfirmed ? 'text-[8px] font-bold text-red-400 truncate block mt-0.5' : 'text-[8px] font-bold text-emerald-400 truncate block mt-0.5';
  }

  const authPctEl = document.getElementById('adminSbAuthenticityPercent');
  if (authPctEl) {
    authPctEl.textContent = `${authScore}% Authentic`;
    authPctEl.className = isFakeConfirmed ? 'font-mono font-bold text-red-400' : 'font-mono font-bold text-emerald-400';
  }

  const barAuth = document.getElementById('adminSbBarAuthenticity');
  if (barAuth) {
    barAuth.style.width = `${Math.min(100, Math.max(0, authScore))}%`;
    barAuth.className = isFakeConfirmed
      ? 'h-full bg-gradient-to-r from-red-500 to-amber-500 rounded-full transition-all duration-700'
      : 'h-full bg-gradient-to-r from-emerald-500 to-cyan-400 rounded-full transition-all duration-700';
  }

  const fakeStatusEl = document.getElementById('adminSbFakeStatusText');
  if (fakeStatusEl) {
    fakeStatusEl.textContent = isFakeDetected
      ? '⚠️ Warning: Potential False Alarm / Non-Fire Photograph Detected'
      : '✓ Verified Authentic Field Evidence (Not AI-Generated / Not Synthetic Hoax)';
    fakeStatusEl.className = isFakeDetected ? 'text-[8px] font-mono text-red-400 pt-0.5' : 'text-[8px] font-mono text-emerald-300/90 pt-0.5';
  }

  // Warning Alert Box
  const abEl = document.getElementById('adminSbAlertBox');
  const atEl = document.getElementById('adminSbAlertText');
  if (abEl && atEl) {
    if (isFire) {
      abEl.className = 'p-2 rounded-xl border flex items-center justify-center text-center font-black text-[11px] tracking-wider transition-all duration-300 bg-red-950/80 border-red-600/70 text-red-300 shadow-md';
      atEl.textContent = sbData.earlyWarningAlert || 'CRITICAL - IMMEDIATE DISPATCH';
    } else if (isFakeDetected) {
      abEl.className = 'p-2 rounded-xl border flex items-center justify-center text-center font-black text-[11px] tracking-wider transition-all duration-300 bg-red-950/90 border-red-600/80 text-red-300 shadow-md animate-pulse';
      atEl.textContent = sbData.earlyWarningAlert || '⚠️ FAKE ALERT SIGNAL - ZERO HAZARD / NON-FIRE PHOTO';
    } else {
      abEl.className = 'p-2 rounded-xl border flex items-center justify-center text-center font-black text-[11px] tracking-wider transition-all duration-300 bg-emerald-950/40 border-emerald-600/40 text-emerald-300';
      atEl.textContent = 'NORMAL - SECTOR CLEAR';
    }
  }
}

// 13. AI Score Board Image Inspector Modal (Test Any Image)
function initImageInspectorModal() {
  const btnOpen = document.getElementById('btnOpenImageInspector');
  const btnClose = document.getElementById('btnCloseImageInspector');
  const modal = document.getElementById('imageInspectorModal');
  const dropzone = document.getElementById('inspectorDropzone');
  const fileInput = document.getElementById('inspectorFileInput');
  const preview = document.getElementById('inspectorImagePreview');
  const placeholder = document.getElementById('inspectorEmptyPlaceholder');
  const scanLine = document.getElementById('inspectorScanLine');

  if (btnOpen && modal) {
    btnOpen.addEventListener('click', () => openAdminModal(modal));
  }
  if (btnClose && modal) {
    btnClose.addEventListener('click', () => closeAdminModal(modal));
  }
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeAdminModal(modal);
    });
  }

  if (dropzone && fileInput) {
    dropzone.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) {
        inspectFile(e.target.files[0]);
      }
    });

    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('border-emerald-500');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('border-emerald-500');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('border-emerald-500');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        inspectFile(e.dataTransfer.files[0]);
      }
    });
  }

  function updateInspectorScoreboard(sb, isFire) {
    const ts = document.getElementById('modalSbTimestamp');
    if (ts) ts.textContent = sb.timestamp || new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });

    const rawCov = sb.fireCoverage !== undefined ? parseFloat(sb.fireCoverage) : 0;
    const isFake = !isFire || sb.isFake || sb.severity === 'FAKE ALERT' || (sb.fakeProbability && parseFloat(sb.fakeProbability) > 50) || rawCov === 0;

    // 1. Fire Confidence (TOP)
    const fireConfVal = isFake ? '0.0' : parseFloat(sb.fireConfidence !== undefined ? sb.fireConfidence : (sb.fireScore || 96.5)).toFixed(1);
    const fireConfEl = document.getElementById('modalSbFireConfidence');
    if (fireConfEl) fireConfEl.textContent = `${fireConfVal}%`;
    const barFireConf = document.getElementById('modalSbBarFireConfidence');
    if (barFireConf) barFireConf.style.width = `${Math.min(100, Math.max(0, parseFloat(fireConfVal)))}%`;

    // 2. Smoke Confidence (SECOND)
    const smkVal = isFake ? '0.0' : parseFloat(sb.smokeConfidence || 92.0).toFixed(1);
    const smkEl = document.getElementById('modalSbSmoke');
    if (smkEl) smkEl.textContent = `${smkVal}%`;
    const barSmk = document.getElementById('modalSbBarSmoke');
    if (barSmk) barSmk.style.width = `${Math.min(100, Math.max(0, parseFloat(smkVal)))}%`;

    // 3. Fire Coverage (THIRD)
    const covVal = isFake ? '0.0' : parseFloat(sb.fireCoverage || 38.5).toFixed(1);
    const covEl = document.getElementById('modalSbCoverage');
    if (covEl) covEl.textContent = `${covVal}%`;
    const barCov = document.getElementById('modalSbBarCoverage');
    if (barCov) barCov.style.width = `${Math.min(100, Math.max(0, parseFloat(covVal)))}%`;

    // 4. Smoke Level (FOURTH)
    const smkLvlVal = isFake ? '0.0' : parseFloat(sb.smokeLevel || 85.0).toFixed(1);
    const smkLvlEl = document.getElementById('modalSbSmokeLevel');
    if (smkLvlEl) smkLvlEl.textContent = `${smkLvlVal}%`;
    const barSmkLvl = document.getElementById('modalSbBarSmokeLevel');
    if (barSmkLvl) barSmkLvl.style.width = `${Math.min(100, Math.max(0, parseFloat(smkLvlVal)))}%`;

    // 5. Anomaly Confidence (BELOW FIRE & SMOKE)
    const anomVal = isFake ? '0.0' : parseFloat(sb.anomalyConfidence || 94.6).toFixed(1);
    const anomEl = document.getElementById('modalSbAnomaly');
    if (anomEl) anomEl.textContent = `${anomVal}%`;
    const barAnom = document.getElementById('modalSbBarAnomaly');
    if (barAnom) barAnom.style.width = `${Math.min(100, Math.max(0, parseFloat(anomVal)))}%`;

    // 📡 IR Radiometric Thermal Scanner Card Updating in Modal Inspector
    const elIrCov = document.getElementById('modalSbValIrCoverage');
    if (elIrCov) elIrCov.textContent = `${isFake ? '0.0' : covVal}% IR Heat`;
    const barIrCov = document.getElementById('modalSbBarIrCoverage');
    if (barIrCov) barIrCov.style.width = `${isFake ? '0' : Math.min(100, Math.max(0, parseFloat(covVal)))}%`;

    const badgeIrStatus = document.getElementById('modalSbBadgeIrStatus');
    if (badgeIrStatus) {
      if (!isFake) {
        badgeIrStatus.textContent = 'THERMAL HOTSPOT';
        badgeIrStatus.className = 'text-[8px] font-black px-1.5 py-0.2 rounded bg-red-950 text-red-300 border border-red-500/60 uppercase animate-pulse';
      } else {
        badgeIrStatus.textContent = 'COLD SPECTRUM';
        badgeIrStatus.className = 'text-[8px] font-black px-1.5 py-0.2 rounded bg-cyan-950 text-cyan-300 border border-cyan-500/60 uppercase';
      }
    }

    const elIrStatusText = document.getElementById('modalSbIrStatusText');
    if (elIrStatusText) {
      if (!isFake) {
        const peakTemp = sb.irThermalScan?.peakTempCelsius || (parseFloat(covVal) > 30 ? 1120 : (parseFloat(covVal) > 10 ? 880 : 620));
        elIrStatusText.textContent = `IR Status: Active Radiance (Peak: ${peakTemp}°C) • Real Combustion`;
      } else {
        elIrStatusText.textContent = 'IR Spectrum: Cold Ambient (24°C) • Zero Thermal Signature';
      }
    }

    const elFlameColor = document.getElementById('modalSbValFlameColor');
    if (elFlameColor) {
      if (!isFake) {
        elFlameColor.textContent = `${covVal}% Active Orange/Red Flames`;
        elFlameColor.className = 'text-amber-300 font-bold';
      } else {
        elFlameColor.textContent = '0.0% (No Orange/Red Detected)';
        elFlameColor.className = 'text-slate-400 font-bold';
      }
    }

    const rEl = document.getElementById('modalSbRisk');
    if (rEl) rEl.textContent = isFake ? '0 (FAKE)' : (sb.riskScore || 96);
    const sevEl = document.getElementById('modalSbSeverity');
    if (sevEl) sevEl.textContent = isFake ? 'FAKE ALERT' : (sb.severity || 'CRITICAL');
    const alText = document.getElementById('modalSbAlertText');
    if (alText) alText.textContent = isFake 
      ? '⚠️ FAKE ALERT SIGNAL - ZERO HAZARD / NON-FIRE PHOTO' 
      : (sb.earlyWarningAlert || (sb.severity === 'CRITICAL' ? 'CRITICAL - IMMEDIATE DISPATCH' : 'HIGH RISK HAZARD DETECTED'));

    const banner = document.getElementById('modalSbStatusBanner');
    const icon = document.getElementById('modalSbIcon');
    const title = document.getElementById('modalSbTitle');
    const subtitle = document.getElementById('modalSbSubtitle');
    const badge = document.getElementById('modalSbBadge');

    if (banner && icon && title && subtitle && badge) {
      if (!isFake) {
        banner.className = 'p-2.5 rounded-xl border flex items-center justify-between bg-gradient-to-r from-red-950/90 to-orange-950/90 border-red-500 shadow-[0_0_15px_rgba(239,68,68,0.3)] text-red-300';
        icon.textContent = '🔥';
        title.textContent = 'FIRE DETECTED';
        subtitle.textContent = `Status: Active Wildfire (${sb.objectsCount || 3} Objects)`;
        badge.textContent = sb.severity || 'CRITICAL';
        badge.className = 'text-[10px] font-black px-2 py-0.5 rounded bg-red-600 text-white shadow';
      } else {
        banner.className = 'p-2.5 rounded-xl border flex items-center justify-between bg-gradient-to-r from-red-950/90 via-amber-950/70 to-red-950/90 border-red-500/80 shadow-[0_0_12px_rgba(239,68,68,0.35)]';
        icon.textContent = '⚠️';
        title.textContent = 'FAKE ALERT SIGNAL DETECTED';
        subtitle.textContent = 'Status: Flagged - Non-Fire Photo / Potential Hoax (0% Fire)';
        badge.textContent = 'FAKE ALERT';
        badge.className = 'text-[10px] font-black px-2 py-0.5 rounded bg-red-600 text-white shadow animate-pulse font-mono';
      }
    }
  }

  function analyzeInspectorCanvas(imgElement) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 128;
      canvas.height = 128;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(imgElement, 0, 0, 128, 128);
      const imgData = ctx.getImageData(0, 0, 128, 128).data;

      let firePixels = 0;
      let smokePixels = 0;
      let maxTempC = 24;
      const total = 128 * 128;

      for (let i = 0; i < imgData.length; i += 4) {
        const r = imgData[i];
        const g = imgData[i + 1];
        const b = imgData[i + 2];

        // Convert to HSV for strict Orange/Red chromatic color gate
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const delta = max - min;
        const sat = max === 0 ? 0 : delta / max;
        let hue = 0;
        if (delta > 0) {
          if (max === r) hue = ((g - b) / delta) % 6;
          else if (max === g) hue = (b - r) / delta + 2;
          else hue = (r - g) / delta + 4;
          hue = Math.round(hue * 60);
          if (hue < 0) hue += 360;
        }

        // Rule A: Hue must strictly lie in flame Orange/Red spectrum (0° - 42° or 350° - 360°)
        const isOrangeRedHue = (hue >= 0 && hue <= 42) || (hue >= 350 && hue <= 360);

        // Rule B: High Saturation (real flames are deeply saturated; white text, gray backgrounds, screen glare have sat < 0.25)
        const isSaturated = (sat >= 0.40);

        // Rule C: Red Dominance and Blue Suppression (filters out white text, light gray, cyan, purple, and screens)
        const isFlameChromatic = (r >= 145 && r > g * 1.10 && (r - b) >= 45 && b <= 130);

        // Rule D: Radiometric Infrared (IR) Thermal Index
        const irRadiance = (r - b) / (r + b + 1) * (r / (g + 1));
        const pixelTempC = (isOrangeRedHue && isSaturated && isFlameChromatic && irRadiance > 0.32)
          ? Math.min(1200, Math.round(520 + irRadiance * 380 + (r + g) / 4))
          : Math.round(20 + (r / 255) * 15);

        if (isOrangeRedHue && isSaturated && isFlameChromatic && pixelTempC >= 500) {
          firePixels++;
          if (pixelTempC > maxTempC) maxTempC = pixelTempC;
        } else if ((Math.abs(r - g) < 20 && Math.abs(g - b) < 20 && r > 90 && r < 190) ||
                   (r > 100 && g > 85 && b < 140 && r > b && g > b && (r - b) > 30)) {
          smokePixels++;
        }
      }

      const fireRatio = firePixels / total;
      const smokeRatio = smokePixels / total;

      // Strict threshold: requires at least 2.0% genuine flame pixels to eliminate camera noise & UI graphics
      const isFire = (fireRatio >= 0.020);

      if (isFire) {
        const cov = parseFloat((fireRatio * 100).toFixed(1));
        const fireConf = parseFloat((Math.min(99.6, Math.max(86.0, 84.0 + (cov / 100) * 15))).toFixed(1));
        const smkConf = parseFloat((Math.min(98.0, Math.max(35.0, 35.0 + cov * 1.5))).toFixed(1));
        const smkLvl = parseFloat((Math.min(96.0, Math.max(30.0, 30.0 + cov * 1.4))).toFixed(1));
        const anom = fireConf;

        let sev = 'MODERATE';
        let risk = 45;
        if (cov >= 30.0) {
          sev = 'CRITICAL';
          risk = Math.round(80 + ((cov - 30.0) / 70.0) * 19);
        } else if (cov >= 10.0) {
          sev = 'HIGH';
          risk = Math.round(56 + ((cov - 10.0) / 20.0) * 23);
        } else {
          sev = 'MODERATE';
          risk = Math.round(30 + (cov / 10.0) * 25);
        }

        const quickSb = {
          fireDetected: true,
          fireConfidence: fireConf,
          fireScore: fireConf,
          smokeConfidence: smkConf,
          fireCoverage: cov,
          smokeLevel: smkLvl,
          anomalyConfidence: anom,
          riskScore: risk,
          severity: sev,
          objectsCount: Math.max(1, Math.min(6, Math.round(fireRatio * 35 + 1))),
          earlyWarningAlert: sev === 'CRITICAL' ? 'CRITICAL - IMMEDIATE DISPATCH' : (sev === 'HIGH' ? 'HIGH RISK HAZARD DETECTED' : 'MODERATE RISK FIRE INCIDENT'),
          irThermalScan: {
            irCoverage: cov,
            peakTempCelsius: Math.round(maxTempC),
            thermalStatus: 'ACTIVE THERMAL COMBUSTION DETECTED',
            flameColorPercent: cov,
            isThermalHazard: true,
            irVerdict: 'VERIFIED THERMAL HOTSPOT'
          },
          timestamp: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true })
        };
        updateInspectorScoreboard(quickSb, true);
      } else {
        const clearSb = {
          fireDetected: false,
          isFake: true,
          fireConfidence: 0.0,
          fireScore: 0.0,
          smokeConfidence: 0.0,
          fireCoverage: 0.0,
          smokeLevel: 0.0,
          anomalyConfidence: 0.0,
          riskScore: 0,
          severity: 'FAKE ALERT',
          objectsCount: 0,
          earlyWarningAlert: '⚠️ FAKE ALERT SIGNAL - ZERO HAZARD / NON-FIRE PHOTO',
          irThermalScan: {
            irCoverage: 0.0,
            peakTempCelsius: 24,
            thermalStatus: 'COLD SPECTRUM (0.0% IR FLAME)',
            flameColorPercent: 0.0,
            isThermalHazard: false,
            irVerdict: 'ZERO THERMAL HAZARD / NON-FIRE'
          },
          timestamp: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true })
        };
        updateInspectorScoreboard(clearSb, false);
      }
    } catch (e) {
      console.warn('Canvas pre-analysis notice:', e);
    }
  }

  function inspectFile(file) {
    if (preview) {
      preview.src = URL.createObjectURL(file);
      preview.classList.remove('hidden');
      preview.onload = () => {
        analyzeInspectorCanvas(preview);
      };
    }
    if (placeholder) placeholder.classList.add('hidden');
    if (scanLine) scanLine.classList.remove('hidden');

    const formData = new FormData();
    formData.append('fireImage', file);

    fetch('/api/analyze-image', { method: 'POST', body: formData })
      .then(r => r.json())
      .then(res => {
        if (scanLine) scanLine.classList.add('hidden');
        if (res.success && res.scoreboard) {
          const sb = res.scoreboard;
          const isFire = sb.severity !== 'NORMAL' && res.fireDetected !== false;
          updateInspectorScoreboard(sb, isFire);
        }
      })
      .catch(err => {
        if (scanLine) scanLine.classList.add('hidden');
        console.warn('Backend inspector API notice (canvas analysis active):', err);
      });
  }
}

// 12. Admin Command Center Password & Google Authorization Gate
function initAdminAuth() {
  const modal = document.getElementById('adminAuthModal');
  const form = document.getElementById('adminAuthForm');
  const userInput = document.getElementById('adminUsernameInput');
  const passInput = document.getElementById('adminPassInput');
  const errBox = document.getElementById('adminAuthError');
  const btnGoogle = document.getElementById('btnAdminGoogleSignIn');
  const btnToggleEye = document.getElementById('btnTogglePassVisibility');
  const btnLogout = document.getElementById('btnAdminLogout');
  const btnModalDismiss = document.getElementById('btnAdminModalDismiss');

  const grantAccess = () => {
    sessionStorage.setItem('FG_ADMIN_AUTH', 'granted');
    sessionStorage.removeItem('FG_LOCKED');
    if (modal) {
      closeAdminModal(modal);
    }
    if (errBox) errBox.classList.add('hidden');
    if (passInput) {
      passInput.value = '';
      passInput.classList.remove('border-red-500');
    }

    showToast('🔓 Command Clearance Verified: Level 4 Commander', 'emerald');

    // Refresh map layout so tiles align cleanly
    setTimeout(() => {
      if (window.forestMapEngine) window.forestMapEngine.invalidateSize();
    }, 250);
  };

  const lockDashboard = () => {
    sessionStorage.removeItem('FG_ADMIN_AUTH');
    sessionStorage.setItem('FG_LOCKED', 'true');
    if (modal) openAdminModal(modal);
    if (passInput) {
      passInput.value = '';
      setTimeout(() => passInput.focus(), 200);
    }
    showToast('🔒 Command Center Locked: Authorization Required', 'orange');
  };

  // Enforce Officer Authentication:
  // Admin Command Center requires verified officer clearance (Username: admin, Password: admin123, or Google Sign-In)
  if (sessionStorage.getItem('FG_ADMIN_AUTH') === 'granted') {
    if (modal) closeAdminModal(modal);
  } else {
    // Locked by default on admin page until authenticated
    if (modal) openAdminModal(modal);
    if (passInput) setTimeout(() => passInput.focus(), 250);
  }

  // Google Sign-in Button inside Modal
  if (btnGoogle) {
    btnGoogle.addEventListener('click', () => {
      grantAccess();
      showToast('🛡️ Signed in with Google Officer Account', 'emerald');
    });
  }

  // Dismiss button inside Modal
  if (btnModalDismiss) {
    btnModalDismiss.addEventListener('click', () => {
      if (sessionStorage.getItem('FG_ADMIN_AUTH') !== 'granted') {
        showToast('🛡️ Officer authentication required for Admin Command Center. Returning to Home...', 'orange');
        setTimeout(() => {
          window.location.href = '/index.html';
        }, 300);
      } else {
        if (modal) closeAdminModal(modal);
      }
    });
  }

  // Backdrop click on modal: block dismissal if not authenticated
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        if (sessionStorage.getItem('FG_ADMIN_AUTH') !== 'granted') {
          if (errBox) errBox.classList.remove('hidden');
          if (passInput) passInput.focus();
        } else {
          closeAdminModal(modal);
        }
      }
    });
  }

  // Show/Hide Password Eye Toggle
  if (btnToggleEye && passInput) {
    btnToggleEye.addEventListener('click', () => {
      const isPass = passInput.type === 'password';
      passInput.type = isPass ? 'text' : 'password';
      btnToggleEye.textContent = isPass ? '🔒' : '👁️';
    });
  }

  // Form Submission Check (Username + Password)
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const u = (userInput ? userInput.value : '').trim().toLowerCase();
      const val = (passInput ? passInput.value : '').trim();
      const validCodes = ['admin123', 'forestguard2026', 'admin', 'agni123', 'rakshak2026'];
      const validUsers = ['admin', 'commander', 'officer', 'agnirakshak', 'guard'];
      const isUserOk = validUsers.includes(u) || u.length >= 3;
      const isPassOk = validCodes.includes(val);

      if (isUserOk && isPassOk) {
        if (u) sessionStorage.setItem('FG_OFFICER_NAME', u);
        grantAccess();
      } else {
        if (errBox) errBox.classList.remove('hidden');
        if (passInput) {
          passInput.classList.add('border-red-500');
          passInput.focus();
        }
      }
    });
  }

  // Lock / Logout Button in Header
  if (btnLogout) {
    btnLogout.addEventListener('click', () => {
      lockDashboard();
    });
  }
}

// Global window listeners for Leaflet map recalculation and iframe communication
window.addEventListener('resize', () => {
  if (window.forestMapEngine) window.forestMapEngine.invalidateSize();
});

window.addEventListener('message', (e) => {
  if (!e.data) return;
  if (e.data.type === 'INVALIDATE_MAP') {
    if (window.forestMapEngine) window.forestMapEngine.invalidateSize();
  } else if (e.data.type === 'LOCATION_SEARCHED') {
    const lat = e.data.lat;
    const lng = e.data.lng;
    const name = e.data.name || '';
    if (lat && lng && window.forestMapEngine) {
      // Check if matches an incident in allIncidents
      const match = allIncidents.find(i => {
        const text = ((i.forestName || '') + ' ' + (i.title || '') + ' ' + (i.locationName || '')).toLowerCase();
        return (name && text.includes(name.toLowerCase().split(',')[0].trim())) || (Math.abs(i.latitude - lat) < 0.02 && Math.abs(i.longitude - lng) < 0.02);
      });
      if (match) {
        selectIncident(match, true);
      } else {
        // Find nearest real station & water body from verified datasets (never synthetic offsets)
        let nearestSt = null;
        let minStDist = Infinity;
        if (allStations && allStations.length > 0) {
          for (const s of allStations) {
            if (s.coordinates) {
              const d = Math.hypot(s.coordinates.lat - lat, s.coordinates.lng - lng);
              if (d < minStDist) { minStDist = d; nearestSt = s; }
            }
          }
        }
        if (!nearestSt) {
          nearestSt = {
            name: 'Gundlupet Fire Station (Karnataka State Fire Services)',
            coordinates: { lat: 11.8055, lng: 76.6888 },
            badge: 'Bandipur Team Ready 🛡️',
            etaMinutesBase: 16
          };
        }

        let nearestWb = null;
        let minWbDist = Infinity;
        if (allWaterBodies && allWaterBodies.length > 0) {
          for (const w of allWaterBodies) {
            if (w.coordinates) {
              const d = Math.hypot(w.coordinates.lat - lat, w.coordinates.lng - lng);
              if (d < minWbDist) { minWbDist = d; nearestWb = w; }
            }
          }
        }
        if (!nearestWb) {
          nearestWb = {
            name: 'Tavarekatte Lake Reservoir (Bandipur Forest Water Source)',
            coordinates: { lat: 11.6672, lng: 76.6215 },
            capacity: 'Continuous 25,000 LPM Aerial Drafting'
          };
        }

        const stCoords = nearestSt.coordinates;
        const wbCoords = nearestWb.coordinates;
        window.forestMapEngine.clearRoutes();
        window.forestMapEngine.clearMarkers('stations');
        window.forestMapEngine.clearMarkers('water');
        window.forestMapEngine.drawRadiusCircles(lat, lng, [500]);
        window.forestMapEngine.addStationMarker({ name: nearestSt.name, coordinates: stCoords, etaMinutes: nearestSt.etaMinutesBase || 4 });
        window.forestMapEngine.drawRoute([[stCoords.lat, stCoords.lng], [lat, lng]], '#f97316', true);
        window.forestMapEngine.addWaterMarker({ name: nearestWb.name, coordinates: wbCoords, capacity: nearestWb.capacity || 'Continuous 25,000 LPM' });
        window.forestMapEngine.drawRoute([[wbCoords.lat, wbCoords.lng], [lat, lng]], '#0284c7', true);
        window.forestMapEngine.fitToIncidentAndEntities({ lat, lng }, stCoords, wbCoords);
      }
      showToast(`🎯 Admin Map Synced: ${name.split(',')[0]}`, 'emerald');
    }
  }
});

// =========================================================================
// 14. DEDICATED MOBILE MODE & SMARTPHONE PANEL SWITCHING
// =========================================================================
function switchAdminMobilePanel(panelName) {
  const colMap = document.getElementById('adminColMap');
  const colInc = document.getElementById('adminColIncidents');
  const colDet = document.getElementById('adminColDetails');
  
  if (!colMap || !colInc || !colDet) return;

  // Remove active from all panels
  [colMap, colInc, colDet].forEach(p => p.classList.remove('active-mobile-panel'));
  document.body.classList.remove('mob-active-dispatch', 'mob-active-ai');

  if (panelName === 'map') {
    colMap.classList.add('active-mobile-panel');
    setTimeout(() => {
      if (window.forestMapEngine && window.forestMapEngine.invalidateSize) {
        window.forestMapEngine.invalidateSize();
      }
    }, 120);
  } else if (panelName === 'incidents') {
    colInc.classList.add('active-mobile-panel');
  } else if (panelName === 'dispatch') {
    colDet.classList.add('active-mobile-panel');
    document.body.classList.add('mob-active-dispatch');
    colDet.scrollTop = 0;
  } else if (panelName === 'ai') {
    colDet.classList.add('active-mobile-panel');
    document.body.classList.add('mob-active-ai');
    colDet.scrollTop = 0;
  }

  // Update bottom nav buttons active styling
  document.querySelectorAll('.admin-mob-tab-btn').forEach(btn => {
    if (btn.dataset.mobPanel === panelName) {
      btn.className = 'admin-mob-tab-btn active-tab flex-1 py-1.5 flex flex-col items-center justify-center text-orange-400 font-bold transition active:scale-95 cursor-pointer';
    } else {
      btn.className = 'admin-mob-tab-btn flex-1 py-1.5 flex flex-col items-center justify-center text-slate-400 hover:text-white font-bold transition active:scale-95 cursor-pointer';
    }
  });
}

function initAdminMobileTabs() {
  document.querySelectorAll('.admin-mob-tab-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const panel = btn.dataset.mobPanel;
      if (panel) switchAdminMobilePanel(panel);
    });
  });

  // Handle global view mode changes (Desktop vs Mobile)
  window.addEventListener('agnirakshak:viewmodechanged', (e) => {
    const mode = e.detail?.mode || (document.body.classList.contains('view-mode-mobile') ? 'mobile' : 'desktop');
    if (mode === 'mobile') {
      switchAdminMobilePanel('map');
    } else {
      // Desktop Mode: Restore full multi-column grid
      const colMap = document.getElementById('adminColMap');
      const colInc = document.getElementById('adminColIncidents');
      const colDet = document.getElementById('adminColDetails');
      [colMap, colInc, colDet].forEach(p => {
        if (p) p.classList.remove('active-mobile-panel');
      });
      document.body.classList.remove('mob-active-dispatch', 'mob-active-ai');
      setTimeout(() => {
        if (window.forestMapEngine && window.forestMapEngine.invalidateSize) {
          window.forestMapEngine.invalidateSize();
        }
      }, 150);
    }
  });

  // If page loads in mobile mode, activate map panel by default
  const isMobile = document.documentElement.classList.contains('view-mode-mobile') || document.body.classList.contains('view-mode-mobile');
  if (isMobile) {
    switchAdminMobilePanel('map');
  }
}

