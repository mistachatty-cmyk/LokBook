import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GLOBE_CONFIG, WORLD_SKINS, LOK_REGIONS, OSM_ATTRIBUTION } from '../constants.jsx';
import { loadRegion, regionAt, buildingsNear, roadsFor } from '../engine/regions.js';
import { createStreetScene } from '../engine/streetScene.js';
import { isChunkLoadError, reloadForNewBuild } from '../appRecovery.js';
import { mapQuality } from '../engine/mapQuality.js';
import { THEMES } from '../theme/theme.js';
import { postsInBounds, putPost, capabilities } from '../engine/worldStore.js';

// Flat starfield image, used ONLY as the CSS backdrop behind the modal — it is
// what you see the instant World opens and during the loading/error states,
// before any WebGL exists. Generated locally (same memoised-canvas pattern as
// Easel.jsx's getGrainTexture) so it needs no network.
//
// The 3D scene does NOT use this; see buildStarfield() below. Painting it onto
// globe.gl's background sphere is what made the stars look blurry, oversized
// and pixelated — that sphere magnifies the texture enormously, and no amount
// of source resolution fixes it.
const STARFIELD_SIZE = 2048;
const starfieldCache = new Map();
function getStarfieldDataUrl(density = 160, tint = '#ffffff') {
  const key = `${density}|${tint}`;
  if (starfieldCache.has(key)) return starfieldCache.get(key);
  const size = STARFIELD_SIZE;
  const cv = document.createElement('canvas');
  cv.width = size; cv.height = size;
  const ctx = cv.getContext('2d');
  // Density is authored against the old 512 canvas; scale by area so the sky
  // keeps the same visual star-count-per-degree at the higher resolution.
  const count = Math.round(density * (size / 512) * (size / 512) * 0.5);
  for (let i = 0; i < count; i++) {
    const x = Math.random() * size, y = Math.random() * size;
    // Mostly pinpoints, a few slightly brighter — real skies aren't uniform.
    const bright = Math.random();
    const r = bright > 0.985 ? 1.6 + Math.random() * 1.1
            : bright > 0.9  ? 0.9 + Math.random() * 0.5
            : 0.35 + Math.random() * 0.45;
    const a = 0.25 + Math.random() * 0.75;
    const rgb = tint === '#ffffff' ? '255,255,255' : hexToRgb(tint);
    // Radial gradient gives an antialiased core+halo; a flat arc at this size
    // renders as a visible hard-edged disc when magnified onto the sphere.
    const g = ctx.createRadialGradient(x, y, 0, x, y, r * 2.2);
    g.addColorStop(0, `rgba(${rgb},${a})`);
    g.addColorStop(0.4, `rgba(${rgb},${a * 0.5})`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(x, y, r * 2.2, 0, Math.PI * 2); ctx.fill();
  }
  const url = cv.toDataURL();
  starfieldCache.set(key, url);
  return url;
}
function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
}

// Turns a {z}/{x}/{y} template from GLOBE_CONFIG.tileLayerOptions into a real
// URL. Templates come in both orders ({z}/{y}/{x} for ArcGIS, {z}/{x}/{y} for
// OSM) and OSM also wants a subdomain, so substitution is by token rather than
// positional. Kept here because it's presentation detail, not config.
function tileUrlFor(source, x, y, level) {
  const opt = GLOBE_CONFIG.tileLayerOptions.find(o => o.id === source);
  if (!opt) return '';
  return opt.url
    .replace('{s}', ['a', 'b', 'c'][Math.abs(x + y) % 3])
    .replace('{z}', level).replace('{x}', x).replace('{y}', y);
}

// A real 3D starfield, not a stretched picture of one.
//
// Stars were previously a 2D image handed to .backgroundImageUrl(), which
// paints it onto globe.gl's background sphere. That sphere is enormous, so the
// texture gets magnified hard and the stars read as big, soft, pixelated
// rectangles no matter how much resolution the source has — you cannot win
// that fight with a bigger canvas.
//
// THREE.Points with sizeAttenuation:false draws each star as a fixed
// pixel-sized sprite regardless of distance or zoom, so they stay crisp
// pinpoints forever, and thousands of them cost one draw call.
function buildStarfield(THREE, { count = 2600, tint = '#ffffff' } = {}) {
  // Soft round sprite — a hard square point is exactly the blocky look we're
  // getting rid of.
  const s = 64;
  const cv = document.createElement('canvas');
  cv.width = s; cv.height = s;
  const ctx = cv.getContext('2d');
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.35, 'rgba(255,255,255,0.65)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, s, s);
  const sprite = new THREE.CanvasTexture(cv);

  // Scatter on a large shell around the scene, evenly by area so they don't
  // bunch at the poles.
  const R = 4000;
  const pos = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2;
    const r = Math.sqrt(1 - u * u);
    pos[i * 3] = R * r * Math.cos(th);
    pos[i * 3 + 1] = R * u;
    pos[i * 3 + 2] = R * r * Math.sin(th);
    const b = Math.random();
    sizes[i] = b > 0.99 ? 3.2 : b > 0.93 ? 2.2 : 1.4;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
  const mat = new THREE.PointsMaterial({
    size: 2, sizeAttenuation: false, map: sprite, transparent: true,
    depthWrite: false, blending: THREE.AdditiveBlending,
    color: new THREE.Color(tint),
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  return { points, dispose: () => { geo.dispose(); mat.dispose(); sprite.dispose(); } };
}

// Builds the Three.js primitive for a marker, shaped by the equipped skin's
// markerStyle. Kept to plain geometry/materials already shipped with the
// `three` peer dependency globe.gl already pulls in — no new assets, no GLTF
// loading.
function buildMarkerMesh(THREE, kind, style, color) {
  const isUser = kind === 'user';
  const size = isUser ? 0.55 : 0.32;
  let geometry;
  if (style === 'crystal') geometry = new THREE.OctahedronGeometry(size);
  else if (style === 'orb') geometry = new THREE.SphereGeometry(size, 12, 12);
  else geometry = new THREE.ConeGeometry(size * 0.75, size * 2, 8); // beacon (default)
  const material = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: isUser ? 0.95 : 0.85 });
  const mesh = new THREE.Mesh(geometry, material);
  if (style !== 'orb') mesh.rotation.x = Math.PI; // point the cone/crystal "down" onto the surface
  return mesh;
}

// Real buildings are ~10-100m tall against an ~6371km planet radius — at
// three-globe's default 100-unit radius that's a fraction of a pixel,
// invisible by construction, not by bug. Every "3D buildings on a globe"
// implementation exaggerates height for exactly this reason; this constant
// is that deliberate exaggeration, tuned against the ~1.5-3 unit camera
// distance `minDistance` now allows so a real building actually reads as a
// building rather than a bump.
const BUILDING_UNITS_PER_LEVEL = 0.09;
const DEFAULT_BUILDING_LEVELS = 3;

// (There is deliberately no eye-height constant at globe scale any more. A
// person is 2.7e-5 units tall on a radius-100 sphere; the old one claimed
// 0.054 units — 3,440 m — and was "consistent" only with an equally wrong
// building height. Street level lives in engine/streetScene.js, in metres.)

// A building's OSM `levels`/`height` tags, normalised to a level count.
function levelsForBuilding(tags = {}) {
  const lv = parseFloat(tags['building:levels']);
  if (lv > 0) return lv;
  const h = parseFloat(tags.height);
  if (h > 0) return h / 3; // ~3m per storey, the usual rule of thumb
  return DEFAULT_BUILDING_LEVELS;
}

// Extrudes one building footprint (an Overpass `way.geometry` array of
// {lat,lon} points) into a Three.js geometry sitting flush on the globe
// surface at its real location, with "up" following the sphere's local
// normal there rather than a flat world Y-axis (which would leave buildings
// tilted everywhere except directly under the camera).
function buildBuildingGeometry(THREE, globe, footprint, tags) {
  if (!footprint || footprint.length < 3) return null;
  const pts3D = footprint.map(p => {
    const c = globe.getCoords(p.lat, p.lon, 0);
    return new THREE.Vector3(c.x, c.y, c.z);
  });
  const centroid = pts3D.reduce((a, b) => a.add(b), new THREE.Vector3()).divideScalar(pts3D.length);
  const normal = centroid.clone().normalize();
  if (normal.lengthSq() === 0) return null;
  // An arbitrary vector not parallel to `normal`, to seed an orthonormal
  // tangent basis (u, v, normal) at this point on the sphere.
  const seed = Math.abs(normal.y) < 0.99 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  const tangentU = new THREE.Vector3().crossVectors(seed, normal).normalize();
  const tangentV = new THREE.Vector3().crossVectors(normal, tangentU).normalize();
  const shapePts = pts3D.map(p => {
    const rel = p.clone().sub(centroid);
    return new THREE.Vector2(rel.dot(tangentU), rel.dot(tangentV));
  });
  let geo;
  try {
    const shape = new THREE.Shape(shapePts);
    geo = new THREE.ExtrudeGeometry(shape, { depth: levelsForBuilding(tags) * BUILDING_UNITS_PER_LEVEL, bevelEnabled: false });
  } catch { return null; } // a self-intersecting/degenerate footprint throws inside earcut
  // ExtrudeGeometry builds in the shape's own (x, y, z=depth) space — rotate
  // that local frame onto (tangentU, tangentV, normal) so "depth" points away
  // from the planet's centre at this exact spot, then move it into place.
  const basis = new THREE.Matrix4().makeBasis(tangentU, tangentV, normal);
  geo.applyMatrix4(basis);
  geo.translate(centroid.x, centroid.y, centroid.z);
  return geo;
}

// Deep space stays a fixed near-black across every theme (matching how
// every real 3D-globe app renders the void) — it's the atmosphere glow,
// starfield tint, and markers that actually read as "themed," derived
// straight from the app's own theme tokens rather than a separate
// hand-maintained lookup table that only covered 3 of ~62 themes and
// silently fell back to default forever.
// A purchasable skin (see WORLD_SKINS in constants.jsx) overrides the
// theme-derived look with its own fixed texture, atmosphere tint, marker
// shape, and starfield density/tint.
export default function WorldMapViewer({ posts = [], userLocation, theme = 'riso', skin = 'none', gyroMotion = { gamma: 0, beta: 0, alpha: 0 }, onPostClick, onClose, devMode = false, onLocationOverride, onGlobeReady, onThreeReady, viewerId = null }) {
  const containerRef = useRef(null);
  const globeRef = useRef(null);
  const [selectedPost, setSelectedPost] = useState(null);
  const [globeReady, setGlobeReady] = useState(false);
  const cameraRotationRef = useRef({ longitude: 0, latitude: 0 });
  const userMarkerMeshesRef = useRef([]);
  const pulseFrameRef = useRef(0);
  // UI chrome (header, indicators, view selector) can be hidden for a clean
  // shot of the globe. The toggle button itself always stays reachable.
  const [uiVisible, setUiVisible] = useState(true);
  // Rotation: `rotateSpeed` is the target speed the slider is set to;
  // `rotating` is the play/pause flag. Kept separate so pausing doesn't
  // lose whatever speed was dialled in — resuming picks the same speed
  // back up. Both live-patch the existing OrbitControls instance rather
  // than rebuilding the globe.
  const [rotateSpeed, setRotateSpeed] = useState(GLOBE_CONFIG.autoRotateSpeed);
  const [rotating, setRotating] = useState(GLOBE_CONFIG.autoRotate);
  // True only while a "Fly to me" camera animation is in flight. Rotation is
  // force-paused for its duration (an OrbitControls auto-rotate tick fighting
  // an in-progress pointOfView() camera move is exactly the kind of thing
  // that made the globe jitter before) and stays paused once it lands —
  // arriving at your own pin and immediately spinning away from it would
  // defeat the point of flying there.
  const [flying, setFlying] = useState(false);
  const flyTimeoutRef = useRef(null);
  useEffect(() => () => clearTimeout(flyTimeoutRef.current), []);
  // Triple-tap the globe to hide/show the whole UI, as a faster alternative
  // to the 👁 button. Counts taps within a 500ms window; a genuine drag-to-
  // rotate doesn't fire a click event here any more than it does for the
  // existing onGlobeClick handler below, so this doesn't fight OrbitControls.
  const tapCountRef = useRef(0);
  const tapResetTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(tapResetTimerRef.current), []);
  const handleGlobeTap = useCallback(() => {
    // A look-around drag in Street View shouldn't accidentally count toward
    // triple-tap-to-hide — streetViewOnRef is declared further down (same
    // component scope, read here only at call time, well after mount).
    if (streetViewOnRef.current) return;
    tapCountRef.current += 1;
    clearTimeout(tapResetTimerRef.current);
    tapResetTimerRef.current = setTimeout(() => { tapCountRef.current = 0; }, 500);
    if (tapCountRef.current >= 3) {
      tapCountRef.current = 0;
      clearTimeout(tapResetTimerRef.current);
      setUiVisible(v => !v);
    }
  }, []);
  const onLocationOverrideRef = useRef(onLocationOverride);
  useEffect(() => { onLocationOverrideRef.current = onLocationOverride; }, [onLocationOverride]);
  // Optional escape hatch for driving the real globe.gl instance from
  // outside — used only by the Playwright test harness (world-harness.html)
  // to set a close pointOfView() before exercising the buildings toggle,
  // rather than simulating imprecise wheel-zoom gestures. App.jsx never
  // passes this.
  const onGlobeReadyRef = useRef(onGlobeReady);
  useEffect(() => { onGlobeReadyRef.current = onGlobeReady; }, [onGlobeReady]);
  const onThreeReadyRef = useRef(onThreeReady);
  useEffect(() => { onThreeReadyRef.current = onThreeReady; }, [onThreeReady]);

  // 3D building extrusions — on by default now that it's a headline feature
  // rather than a hidden extra; still a real, visible toggle (🏢 in the
  // glass cluster) since it's a live third-party network call and real GPU
  // geometry. Auto-reloads for wherever the camera comes to rest (below,
  // via OrbitControls' 'end' event, debounced) so panning and zooming
  // around the globe keeps showing buildings for the new view without a
  // manual reload tap each time — while still only firing once movement
  // has actually stopped, not on every drag frame, to stay gentle on the
  // public Overpass instance.
  const [buildingsOn, setBuildingsOn] = useState(true);
  const [buildingsLoading, setBuildingsLoading] = useState(false);
  const [buildingsError, setBuildingsError] = useState('');
  const [buildingsCount, setBuildingsCount] = useState(0);
  const buildingsGroupRef = useRef(null);
  const buildingsDisposablesRef = useRef([]);
  const buildingsReqIdRef = useRef(0);
  const [activeRegion, setActiveRegion] = useState(null);
  // True once the camera is low enough that buildings load. Auto-rotation is
  // suppressed while it is set: spinning the planet under someone who is trying
  // to look at a specific block is actively hostile, and it silently carried the
  // camera out of the region between loads (caught by verify:buildings, which
  // measured the longitude drifting ~12 degrees mid-test).
  const [nearGround, setNearGround] = useState(false);
  const nearGroundRef = useRef(false);

  const clearBuildings = useCallback(() => {
    const globe = globeRef.current;
    if (buildingsGroupRef.current && globe) {
      try { globe.scene().remove(buildingsGroupRef.current); } catch {}
    }
    buildingsDisposablesRef.current.forEach(d => { try { d.dispose?.(); } catch {} });
    buildingsDisposablesRef.current = [];
    buildingsGroupRef.current = null;
    setBuildingsCount(0);
  }, []);

  // `overrideLatLng` lets Street View (where the camera hack below leaves
  // globe.pointOfView()'s notion of "altitude" meaningless — target isn't
  // the globe centre any more) request buildings for an exact spot
  // directly, skipping the altitude gate entirely since standing at
  // street level always qualifies.
  const loadBuildings = useCallback(async (overrideLatLng) => {
    const globe = globeRef.current, THREE = threeRef.current;
    if (!globe || !THREE) return;
    let lat, lng, spanDeg;
    // Guard on real coordinates, not just truthiness. This function is used as
    // an onClick handler, and React hands those a PointerEvent as the first
    // argument — which is very truthy and has no lat/lng, so the override branch
    // silently produced a NaN bounding box on every ↻ reload. The call site is
    // fixed too; this is the belt to that pair of braces.
    if (Number.isFinite(overrideLatLng?.lat) && Number.isFinite(overrideLatLng?.lng)) {
      ({ lat, lng } = overrideLatLng);
      spanDeg = 0.0025; // tightest span — you're standing right there
    } else {
      const pov = globe.pointOfView();
      // Real building footprints are only meaningful once you're at
      // street-level altitude — fetching them for a screen-filling chunk of
      // continent would be both useless (you couldn't see individual
      // buildings anyway) and a good way to get an Overpass query timeout.
      if (!pov || pov.altitude > 0.35) {
        setBuildingsError('Zoom in closer first — buildings only load at street-level altitude.');
        return;
      }
      lat = pov.lat; lng = pov.lng;
      // Bbox sized off current altitude, capped small — this is a public,
      // shared Overpass instance, not infrastructure LokBook controls.
      spanDeg = Math.min(0.01, Math.max(0.0025, pov.altitude * 0.02));
    }
    if (!nearGroundRef.current) { nearGroundRef.current = true; setNearGround(true); }
    const myReqId = ++buildingsReqIdRef.current;
    setBuildingsError('');
    setBuildingsLoading(true);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      setBuildingsLoading(false);
      setBuildingsError('Could not work out where the camera is pointing.');
      return;
    }
    const south = lat - spanDeg, north = lat + spanDeg;
    const west = lng - spanDeg, east = lng + spanDeg;
    // ---- Region packs first --------------------------------------------
    // A baked region is pre-simplified, already storey-normalised, and served
    // as a static file from our own origin — no third-party call at all. The
    // Overpass path below only runs OUTSIDE a live region, which is what keeps
    // us inside the OSM Foundation's policy that heavy read users must not
    // lean on their shared infrastructure.
    const region = regionAt(LOK_REGIONS, lat, lng);
    if (region) {
      try {
        const decoded = await loadRegion(region);
        if (myReqId !== buildingsReqIdRef.current) return;
        if (decoded && decoded.length) {
          const near = buildingsNear(decoded, lat, lng, spanDeg * 2, 400);
          clearBuildings();
          const group = new THREE.Group();
          const material = new THREE.MeshNormalMaterial({ flatShading: true });
          buildingsDisposablesRef.current.push(material);
          let built = 0;
          for (const b of near) {
            // The pack carries `levels` already normalised, so the extruder is
            // handed a tag object shaped the way it already expects.
            const geo = buildBuildingGeometry(THREE, globe, b.points.map(p => ({ lat: p.lat, lon: p.lng })),
              { 'building:levels': String(b.levels) });
            if (!geo) continue;
            geo.userData = { wayId: b.wayId, regionId: region.id };
            buildingsDisposablesRef.current.push(geo);
            const mesh = new THREE.Mesh(geo, material);
            mesh.userData = { wayId: b.wayId, regionId: region.id };
            group.add(mesh);
            built++;
          }
          globe.scene().add(group);
          buildingsGroupRef.current = group;
          setBuildingsCount(built);
          setActiveRegion(region);
          setBuildingsLoading(false);
          if (!built) setBuildingsError(`No buildings within range in ${region.name}.`);
          return;
        }
      } catch (err) {
        // A failed pack is not fatal — fall through to the live Overpass path
        // so the user still sees something, and say why in the status chip.
        console.warn('region pack failed, falling back to Overpass:', err?.message);
      }
    }
    setActiveRegion(null);

    try {
      // Same-origin proxy (api/buildings.js), not overpass-api.de directly:
      // its response carries no Access-Control-Allow-Origin header at all
      // (confirmed live against the real API), so a direct browser fetch()
      // is rejected as a CORS failure — the "TypeError: Load failed" seen
      // on real devices. Server-to-server calls aren't subject to CORS, so
      // the proxy makes the exact same Overpass request this used to.
      const res = await fetch('/api/buildings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ south, west, north, east }),
      });
      if (!res.ok) throw new Error(`buildings API ${res.status}`);
      const data = await res.json();
      // A slower/later request finishing after a newer one would otherwise
      // clobber it with stale buildings for wherever the camera used to be.
      if (myReqId !== buildingsReqIdRef.current) return;
      const ways = (data.elements || []).filter(el => el.type === 'way' && el.geometry?.length >= 3).slice(0, 300);
      clearBuildings();
      const group = new THREE.Group();
      const material = new THREE.MeshNormalMaterial({ flatShading: true });
      buildingsDisposablesRef.current.push(material);
      let built = 0;
      for (const way of ways) {
        const geo = buildBuildingGeometry(THREE, globe, way.geometry, way.tags);
        if (!geo) continue;
        buildingsDisposablesRef.current.push(geo);
        group.add(new THREE.Mesh(geo, material));
        built++;
      }
      globe.scene().add(group);
      buildingsGroupRef.current = group;
      setBuildingsCount(built);
      if (!built) setBuildingsError('No tagged buildings found here — try a denser area, or a different map tile source.');
    } catch (err) {
      if (myReqId === buildingsReqIdRef.current) {
        setBuildingsError(`Couldn't load buildings — ${err?.name || 'Error'}: ${err?.message || String(err)}`);
      }
    } finally {
      if (myReqId === buildingsReqIdRef.current) setBuildingsLoading(false);
    }
  }, [clearBuildings]);
  // nearGround used to be maintained ONLY by OrbitControls' 'end' event, which
  // fires when a human finishes a drag or pinch — and never for a programmatic
  // camera move. So "Fly to me" and "fly to this city" both landed at street
  // altitude with auto-rotation still running, and the planet slid out from
  // under you: verify:streetscene measured the camera 2.8 degrees of longitude
  // (~240 km) outside Midtown Manhattan a second and a half after arriving,
  // which is why tapping "3D City" over Times Square found no city there.
  // Polling altitude covers every way the camera can move, human or not.
  // A 300ms poll was not fast enough: OrbitControls' 'change' fires on every
  // frame the camera actually moves — autoRotate frames and damping-decay
  // frames included — so the transition is caught on the first frame instead
  // of up to 300ms and a degree of longitude later. setState is guarded by the
  // ref, so this is one render on transition, not one per frame. The interval
  // stays as a backstop for camera moves that somehow emit no event.
  useEffect(() => {
    if (!globeReady) return;
    const check = () => {
      const pv = globeRef.current?.pointOfView?.();
      const low = !!pv && pv.altitude <= 0.35;
      if (low !== nearGroundRef.current) {
        nearGroundRef.current = low;
        setNearGround(low);
        // Kill the coast in the same frame we notice, rather than waiting for
        // React to re-render and the autoRotate effect to run.
        const c = globeRef.current?.controls?.();
        if (c && low) { c.autoRotate = false; c.enableDamping = false; }
      }
    };
    const controls = globeRef.current?.controls?.();
    controls?.addEventListener?.('change', check);
    const id = setInterval(check, 300);
    check();
    return () => { clearInterval(id); controls?.removeEventListener?.('change', check); };
  }, [globeReady]);

  // Refs so the OrbitControls 'end' listener (added once, inside Effect 1's
  // one-time setup) always calls the current version of these without
  // needing to be in that effect's deps — the same pattern as
  // onPostClickRef above.
  const loadBuildingsRef = useRef(loadBuildings);
  useEffect(() => { loadBuildingsRef.current = loadBuildings; }, [loadBuildings]);
  const buildingsOnRef = useRef(buildingsOn);
  useEffect(() => { buildingsOnRef.current = buildingsOn; }, [buildingsOn]);
  // Timestamp of the user's last manual drag/pinch/wheel on the globe. The
  // gyro-follow effect below reads this to back off for a few seconds after
  // any real interaction — see that effect's comment for why this exists.
  const lastManualInteractionRef = useRef(0);

  useEffect(() => {
    if (!buildingsOn) { clearBuildings(); return; }
    // globeReady flips false while Effect 1 (below) tears down and rebuilds
    // the scene for a theme/skin/tile change — drop the stale group rather
    // than leak its GPU buffers into a scene that no longer exists, and
    // this effect re-fires to reload once the new globe is ready.
    if (globeReady) loadBuildings(); else clearBuildings();
  }, [buildingsOn, globeReady, loadBuildings, clearBuildings]);
  useEffect(() => () => clearBuildings(), [clearBuildings]);
  // The globe.gl chunk is ~2MB — on a weak connection it can fail, or just
  // hang without ever technically rejecting. Previously any failure only
  // hit console.warn/console.error, so the modal's header rendered fine
  // while the globe area stayed permanently blank with zero feedback and
  // no loading indicator either (the outer <Suspense> in App.jsx never
  // actually fires here, since this isn't a React.lazy/use() resource).
  const [status, setStatus] = useState('loading'); // 'loading' | 'ready' | 'error'
  const [errorMsg, setErrorMsg] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  // null = the stylised skin texture (default). Anything else streams real
  // slippy-map tiles at increasing detail as you zoom in.
  // Defaults to real OpenStreetMap tiles, not the decorative Skin texture.
  // Skin is a flat, non-geographic globe wrap — it has no street-level
  // detail at any zoom and no way to derive lat/lng for buildings, so
  // opening on it made the whole point of LokWorld (zoom in, see streets,
  // extrude buildings) invisible by default. A first-time visitor landing
  // on Skin has no way to discover that OpenStreetMap exists one tap away
  // in the Map row below.
  const [tileSource, setTileSource] = useState('OSM');
  // Border frame around the whole view: hairline -> glow -> off. Themed, so it
  // recolours whenever the app theme changes.
  const [frameMode, setFrameMode] = useState('line'); // 'line' | 'glow' | 'off'

  const T = THEMES[theme] || THEMES.riso;
  const skinDef = WORLD_SKINS.find(s => s.id === skin) || WORLD_SKINS[0];
  const starfieldUrl = getStarfieldDataUrl(skinDef.starfieldDensity ?? 160, skinDef.starfieldTint || '#ffffff');

  // Marker data is derived from props but must NOT be part of the globe's
  // creation effect. `posts` arrives as a fresh `.filter()` array and
  // `onPostClick` as a fresh arrow on every single App render, so having them
  // in the init deps tore the globe down and rebuilt it constantly — that is
  // the "loads, then loads again forever" cycle. Creation depends only on
  // things that genuinely change the scene; data updates in a second effect.
  const onPostClickRef = useRef(onPostClick);
  useEffect(() => { onPostClickRef.current = onPostClick; }, [onPostClick]);
  const devModeRef = useRef(devMode);
  useEffect(() => { devModeRef.current = devMode; }, [devMode]);

  const threeRef = useRef(null);
  const disposablesRef = useRef([]);
  const starfieldRef = useRef(null);

  // ---- Effect 1: create the globe. Deps are scene-shaping only. ------------
  useEffect(() => {
    if (!containerRef.current) return;
    setStatus('loading');
    setErrorMsg('');

    // WebGL preflight, so "this browser can't do 3D at all" reports as itself
    // instead of surfacing later as a confusing globe crash.
    try {
      const probe = document.createElement('canvas');
      if (!(probe.getContext('webgl2') || probe.getContext('webgl'))) {
        setStatus('error');
        setErrorMsg("This browser can't render 3D (WebGL unavailable). Try opening LokBook in Safari or Chrome directly rather than inside another app.");
        return;
      }
    } catch { /* fall through and let the real init report the failure */ }

    let cancelled = false;
    let cleanupScene = null;
    const timeoutId = setTimeout(() => {
      if (!cancelled) { setStatus('error'); setErrorMsg("Timed out after 12s loading the globe."); }
    }, 12000);

    Promise.all([import('globe.gl'), import('three')]).then(([{ default: Globe }, THREE]) => {
      if (cancelled) return;
      threeRef.current = THREE;
      onThreeReadyRef.current?.(THREE);
      const themeSettings = {
        backgroundColor: skinDef.backgroundColor || '#000011',
        atmosphereColor: skinDef.atmosphereColor || T.accent,
      };
      const globeTextureUrl = skinDef.textureUrl || '//cdn.jsdelivr.net/npm/three-globe/example/img/earth-night.jpg';
      const globeBumpUrl = skinDef.bumpUrl || '//cdn.jsdelivr.net/npm/three-globe/example/img/earth-topology.png';
      let globe;
      // Declared here, not inside the try block below, so cleanupScene (which
      // runs on every teardown — a theme/skin/tileSource change, or closing
      // World) can actually see it. It used to be declared inside the try
      // block; since cleanupScene is assigned after that block ends,
      // `clearTimeout(buildingsDebounce)` there was a genuine out-of-scope
      // reference — a ReferenceError on every single teardown, caught by the
      // ErrorBoundary around WorldMapViewer, which unmounted the whole modal
      // and revealed whatever page was behind it. That's what made switching
      // map style (which rebuilds the globe) look like "World won't open" /
      // "every click bounces me back to Profile."
      let buildingsDebounce = null;
      // Same reason as buildingsDebounce above: cleanupScene reads this
      // outside the try block, so it must be declared out here too.
      let controls;
      let onControlsSettled;
      try {
        const container = containerRef.current;
        if (!container) return;
        const width = container.clientWidth || window.innerWidth;
        const height = container.clientHeight || window.innerHeight;

        globe = Globe()
          .width(width)
          .height(height)
          .backgroundColor(themeSettings.backgroundColor)
          .atmosphereColor(themeSettings.atmosphereColor)
          .atmosphereAltitude(0.1);

        if (tileSource) {
          // Real slippy-map tiles: streamed per zoom level, so detail keeps
          // resolving as you zoom instead of stretching one fixed texture.
          // GLOBE_CONFIG.tileLayerOptions has existed unused since this feature
          // was written; globe.gl 2.46 finally exposes the engine for it.
          globe
            .globeTileEngineUrl((x, y, l) => tileUrlFor(tileSource, x, y, l))
            .globeTileEngineMaxLevel(GLOBE_CONFIG.tileMaxLevel ?? 13)
            .globeCurvatureResolution(3);
        } else {
          globe.globeImageUrl(globeTextureUrl).bumpImageUrl(globeBumpUrl);
        }

        globeRef.current = globe;
        globe(container);

        // Real 3D stars in the scene, so they stay pinpoint-sharp at any zoom
        // instead of being a magnified texture on the background sphere.
        const density = skinDef.starfieldDensity ?? 160;
        starfieldRef.current = buildStarfield(THREE, {
          count: Math.round(density * 16),
          tint: skinDef.starfieldTint || '#ffffff',
        });
        globe.scene().add(starfieldRef.current.points);

        // Auto-rotation lives on the OrbitControls object, NOT on the globe
        // instance. Calling `.autoRotate()` in the builder chain threw
        // "autoRotate is not a function" on every open, on every device, since
        // the feature was written — the real reason the globe never appeared.
        controls = globe.controls();
        if (controls) {
          controls.autoRotate = GLOBE_CONFIG.autoRotate;
          controls.autoRotateSpeed = GLOBE_CONFIG.autoRotateSpeed;
          // Let people get genuinely close to the surface for detail — down
          // to 1.5 units above three-globe's 100-unit default radius, close
          // enough that street-level tiles (tileMaxLevel:19) and building
          // extrusions actually read as something rather than a flat wash.
          // 101.5 held the camera 95 km up at 1 unit = 63.7 km. Street level
          // is streetScene.js's job now, but orbit should still get close
          // enough to pick out a block.
          controls.minDistance = 100.15;
          controls.maxDistance = 800;
          controls.enableDamping = true;
          controls.dampingFactor = 0.08;
        }

        // Auto-reload buildings for wherever the camera comes to rest —
        // 'end' fires once when a drag/pinch/wheel interaction finishes,
        // not per-frame during it, so this can't turn into a query storm
        // while someone's actively spinning the globe. The 900ms debounce
        // on top absorbs a quick flick-then-settle as one reload, not two.
        onControlsSettled = () => {
          const pv = globe.pointOfView();
          const low = !!pv && pv.altitude <= 0.35;
          if (low !== nearGroundRef.current) { nearGroundRef.current = low; setNearGround(low); }
          if (!buildingsOnRef.current) return;
          clearTimeout(buildingsDebounce);
          buildingsDebounce = setTimeout(() => {
            const p = globe.pointOfView();
            if (p && p.altitude <= 0.35) loadBuildingsRef.current();
          }, 900);
        };
        if (controls) controls.addEventListener('end', onControlsSettled);
        // 'start' fires on the first pointer/wheel movement of a drag, pinch
        // or scroll — the earliest, cheapest signal that the user is
        // steering the camera themselves, which the gyro-follow effect
        // below needs to yield to. See that effect's comment.
        const onControlsStart = () => { lastManualInteractionRef.current = Date.now(); };
        if (controls) controls.addEventListener('start', onControlsStart);

        // Dev-only: reposition the user's own pin by tapping the globe.
        // Reads devMode from a ref rather than the effect's own deps, so
        // toggling dev mode never tears down and rebuilds the scene — same
        // pattern as onPostClickRef above.
        globe.onGlobeClick(({ lat, lng }) => {
          if (!devModeRef.current) return;
          onLocationOverrideRef.current?.({ lat, lng });
        });

        globe.pointOfView({ altitude: 2.5 });
        clearTimeout(timeoutId);
        setGlobeReady(true);
        setStatus('ready');
        onGlobeReadyRef.current?.(globe);
      } catch (err) {
        console.error('Globe initialization error:', err);
        clearTimeout(timeoutId);
        setStatus('error');
        // Surface the real exception. A generic "try again" hid a plain
        // TypeError for several rounds, and console.error is unreadable on a
        // phone — which is where this actually fails.
        setErrorMsg(`${err?.name || 'Error'}: ${err?.message || String(err)}`);
      }
      if (!globe) return;

      // Slow pulse on the user's own marker.
      const animatePulse = () => {
        pulseFrameRef.current = requestAnimationFrame(animatePulse);
        if (!userMarkerMeshesRef.current.length) return;
        const s = 1 + Math.sin(performance.now() / 700) * 0.22;
        userMarkerMeshesRef.current.forEach(m => m.scale.setScalar(s));
      };
      pulseFrameRef.current = requestAnimationFrame(animatePulse);

      const handleResize = () => {
        if (containerRef.current && globeRef.current) {
          globeRef.current.width(containerRef.current.clientWidth);
          globeRef.current.height(containerRef.current.clientHeight);
        }
      };
      window.addEventListener('resize', handleResize);

      // Teardown used to be returned from inside this .then(), where React
      // never sees it — so every rebuild leaked another resize listener and
      // another rAF loop. Hand it to the effect's real cleanup instead.
      cleanupScene = () => {
        window.removeEventListener('resize', handleResize);
        clearTimeout(buildingsDebounce);
        if (controls) controls.removeEventListener('end', onControlsSettled);
        if (controls) controls.removeEventListener('start', onControlsStart);
        // A theme/skin/tile change tears down and rebuilds the whole scene
        // (Effect 1's own deps) — if Street View was active, its camera hack
        // (disabled controls, retargeted at a ground point) belongs to the
        // globe instance being destroyed, not the fresh one about to replace
        // it. Drop back to normal orbit mode so the UI doesn't show Street
        // View controls pointed at nothing.
        if (streetViewOnRef.current) setStreetViewOn(false);
        cancelAnimationFrame(pulseFrameRef.current);
        userMarkerMeshesRef.current = [];
        disposablesRef.current.forEach(d => { try { d.dispose?.(); } catch {} });
        disposablesRef.current = [];
        if (starfieldRef.current) {
          try { globe.scene().remove(starfieldRef.current.points); } catch {}
          starfieldRef.current.dispose();
          starfieldRef.current = null;
        }
        try { globe._destructor?.(); } catch {}
        globeRef.current = null;
      };
    }).catch(err => {
      console.warn('Failed to load globe.gl', err);
      if (!cancelled) {
        clearTimeout(timeoutId);
        setStatus('error');
        setErrorMsg(`Failed to load 3D library — ${err?.name || 'Error'}: ${err?.message || String(err)}`);
      }
    });

    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
      setGlobeReady(false);
      if (cleanupScene) cleanupScene();
    };
  }, [theme, skin, tileSource, retryKey]);

  // Pins read back through the world store. `posts` (this session's own, still
  // local-only) are mirrored in first, so the single-player world behaves
  // exactly as before while every read now goes through the seam that a shared
  // backend will later satisfy.
  const [storeMarkers, setStoreMarkers] = useState([]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (const p of posts) {
        if (typeof p?.latitude === 'number' && typeof p?.longitude === 'number') await putPost(p);
      }
      // Whole-globe bounds: the globe view shows everything at once. Street
      // level will narrow this to the visible box once regions land.
      const rows = await postsInBounds({ south: -90, west: -180, north: 90, east: 180 }, { viewerId });
      if (!cancelled) setStoreMarkers(rows);
    })();
    return () => { cancelled = true; };
  }, [posts, viewerId]);

  // ---- Effect 2: marker data only. Never rebuilds the globe. ---------------
  useEffect(() => {
    const globe = globeRef.current, THREE = threeRef.current;
    if (!globe || !THREE || !globeReady) return;

    const userMarkers = userLocation ? [{
      lat: userLocation.lat, lng: userLocation.lng,
      kind: 'user', color: T.accent, isUser: true,
    }] : [];
    // Markers come from the world store, NOT from filtering the in-memory
    // `posts` array. That filter was the privacy bug: every post's coordinates
    // reached the browser and `only-me` pins were merely not drawn. The store
    // resolves privacy before a row is ever handed back (in SQL once a remote
    // adapter is on), so the component is no longer the thing standing between
    // private data and the screen.
    const postMarkers = storeMarkers.map(p => ({
      id: p.id, lat: p.latitude, lng: p.longitude,
      kind: 'post', color: T.alt || T.accent, post: p,
    }));

    // Release the previous generation's GPU buffers before building new ones.
    disposablesRef.current.forEach(d => { try { d.dispose?.(); } catch {} });
    disposablesRef.current = [];
    userMarkerMeshesRef.current = [];

    globe.objectsData([...userMarkers, ...postMarkers])
      .objectLat(d => d.lat)
      .objectLng(d => d.lng)
      .objectAltitude(0.015)
      .objectThreeObject(d => {
        const mesh = buildMarkerMesh(THREE, d.kind, skinDef.markerStyle || 'beacon', d.color);
        disposablesRef.current.push(mesh.geometry, mesh.material);
        if (d.isUser) userMarkerMeshesRef.current.push(mesh);
        return mesh;
      })
      .onObjectClick(d => {
        if (d.isUser) return;
        setSelectedPost(d.post);
        onPostClickRef.current?.(d.post);
      });
  }, [storeMarkers, userLocation, globeReady, skinDef.markerStyle, T.accent, T.alt]);


  // Live-patch auto-rotate onto the existing OrbitControls instance — no
  // globe rebuild needed, controls() persists for the scene's lifetime.
  useEffect(() => {
    const controls = globeRef.current?.controls();
    if (!controls || !globeReady) return;
    // `nearGround` wins over the play/pause state: at street level the globe
    // must hold still regardless of what the rotation control says.
    controls.autoRotate = rotating && !flying && !nearGround && rotateSpeed > 0;
    controls.autoRotateSpeed = rotateSpeed;
    // Damping is inertia: after autoRotate is switched off the camera keeps
    // coasting as the residual velocity decays. Spinning a whole planet, that
    // reads as weight and is the right call. At street altitude it is a bug —
    // measured 1.25 degrees of longitude of coast after arriving over Times
    // Square, which is 105 km, so "walk here" looked for a city 105 km away
    // and correctly reported there wasn't one. Near the ground, stop means
    // stop.
    controls.enableDamping = !nearGround;
  }, [rotateSpeed, rotating, flying, nearGround, globeReady]);

  // "Fly to me" — animates the camera to the user's own marker via globe.gl's
  // built-in pointOfView(pov, ms) tween. Pauses rotation immediately (so the
  // two camera movements don't fight) and leaves it paused after landing.
  const flyToMe = useCallback(() => {
    if (!globeRef.current || !userLocation) return;
    setRotating(false);
    setFlying(true);
    const DURATION = 1400;
    globeRef.current.pointOfView({ lat: userLocation.lat, lng: userLocation.lng, altitude: 1.6 }, DURATION);
    clearTimeout(flyTimeoutRef.current);
    flyTimeoutRef.current = setTimeout(() => setFlying(false), DURATION);
  }, [userLocation]);

  // Repositions the camera to approach the globe from a different arc —
  // NOT a look-angle tilt. Correction: this was previously labelled with a
  // "Street level" preset implying it lets you look toward the horizon;
  // it doesn't. Checked the actual geometry (OrbitControls always points
  // the camera at `target`, which stays the globe's centre here) and the
  // look direction is exactly antiparallel to the camera's own local "up"
  // at every preset — always straight down at whatever's directly below,
  // just from a different point on the sphere. For an actual horizon-level
  // view, see Street View mode below, which re-targets the camera at a
  // point near the ground instead of the planet's centre.
  const tiltIndexRef = useRef(0);
  const [tiltLabel, setTiltLabel] = useState('Overhead');
  const TILT_PRESETS = [
    { deg: 15, label: 'Overhead' },
    { deg: 55, label: 'Angled' },
    { deg: 82, label: 'Low arc' },
  ];
  const cycleTilt = useCallback(() => {
    const globe = globeRef.current, THREE = threeRef.current;
    if (!globe || !THREE) return;
    const controls = globe.controls();
    const camera = globe.camera?.();
    if (!controls || !camera) return;
    tiltIndexRef.current = (tiltIndexRef.current + 1) % TILT_PRESETS.length;
    const preset = TILT_PRESETS[tiltIndexRef.current];
    const offset = camera.position.clone().sub(controls.target);
    const spherical = new THREE.Spherical().setFromVector3(offset);
    spherical.phi = THREE.MathUtils.degToRad(preset.deg);
    offset.setFromSpherical(spherical);
    camera.position.copy(controls.target).add(offset);
    camera.lookAt(controls.target);
    controls.update();
    setTiltLabel(preset.label);
  }, []);

  // Street mode: stand on the ground at human height and look around, at a
  // scale where a building is a building. The state flag lives here; the
  // machinery is below, next to enterStreetView().
  const [streetViewOn, setStreetViewOn] = useState(false);

  // ---- Street mode ------------------------------------------------------
  // This used to be a camera trick ON the globe: pin the camera 0.054 units
  // above the sphere and call that "eye height". At 1 unit = 63,710 m that is
  // 3,440 m up, which is precisely the "hovers above the street, nothing is
  // extruded" report. There is no pair of constants that fixes it — a person
  // is 2.7e-5 units tall on this sphere, far below any usable near plane.
  //
  // So street mode now hands off to a SEPARATE scene measured in metres
  // (engine/streetScene.js). The globe keeps orbiting duty and is simply
  // hidden underneath; entering builds the metre scene from the region pack
  // for wherever you are standing, exiting disposes it.
  const streetRef = useRef(null);
  const [streetError, setStreetError] = useState('');
  const [streetInfo, setStreetInfo] = useState(null);
  const [ambientMotion, setAmbientMotion] = useState(() => mapQuality().ambientMotion);
  const svExitPovRef = useRef(null);
  const svDraggingRef = useRef(false);
  const svLastPtrRef = useRef({ x: 0, y: 0 });

  const exitStreetView = useCallback(() => {
    try { streetRef.current?.dispose(); } catch {}
    streetRef.current = null;
    setStreetViewOn(false);
    setStreetInfo(null);
    setStreetError('');
    const globe = globeRef.current;
    if (globe && svExitPovRef.current) {
      const c = globe.controls?.();
      if (c) c.enabled = true;
      globe.pointOfView({ lat: svExitPovRef.current.lat, lng: svExitPovRef.current.lng, altitude: 0.25 }, 700);
    }
  }, []);

  const enterStreetView = useCallback(async () => {
    const globe = globeRef.current, THREE = threeRef.current;
    if (!globe || !THREE) return;
    const pov = globe.pointOfView();
    if (!pov) return;
    svExitPovRef.current = { lat: pov.lat, lng: pov.lng };

    const region = regionAt(LOK_REGIONS, pov.lat, pov.lng);
    if (!region) {
      // Nearest live city, so "not here" is actionable rather than a dead end.
      const live = LOK_REGIONS.filter(r => r.status === 'live' && !r.synthetic);
      let best = null, bestD = Infinity;
      for (const r of live) {
        const cl = (r.bbox[0] + r.bbox[2]) / 2, cg = (r.bbox[1] + r.bbox[3]) / 2;
        const d = Math.hypot(cl - pov.lat, cg - pov.lng);
        if (d < bestD) { bestD = d; best = r; }
      }
      setStreetError(best
        ? `No 3D city here yet. Nearest is ${best.name} — tap to fly there.`
        : 'No 3D city here yet.');
      setStreetInfo(best ? { nearest: best } : null);
      return;
    }

    setStreetError('');
    let decoded = null;
    try { decoded = await loadRegion(region); }
    catch (err) { setStreetError(`Could not load ${region.name} — ${err?.name || 'Error'}: ${err?.message || String(err)}`); return; }
    if (!decoded || !decoded.length) {
      setStreetError(`${region.name} has no baked buildings yet.`);
      return;
    }

    const q = mapQuality();
    // A generous working set: the scene's own budget does the real cutting,
    // nearest-first, so the block you stand in survives a low tier.
    const near = buildingsNear(decoded, pov.lat, pov.lng, 0.012, q.maxBuildings * 2);
    const packRoads = roadsFor(region) || [];

    try { globe.controls().enabled = false; } catch {}
    setRotating(false);

    try {
      streetRef.current = createStreetScene({
        THREE,
        container: containerRef.current,
        origin: { lat: pov.lat, lng: pov.lng },
        buildings: near,
        roads: packRoads,
        quality: q,
        ambient: ambientMotion,
        palette: {
          skyTop: T.accent, skyBottom: T.paper, ground: T.alt,
          road: T.ink, wall: T.card,
        },
      });
    } catch (err) {
      setStreetError(`Street mode failed — ${err?.name || 'Error'}: ${err?.message || String(err)}`);
      try { globe.controls().enabled = true; } catch {}
      return;
    }
    setStreetInfo({ region, quality: q, buildings: streetRef.current.state().buildingCount });
    setStreetViewOn(true);
  }, [ambientMotion, T]);

  /** Stop the camera dead before a programmatic move. OrbitControls holds a
   *  pending rotation delta between frames; if auto-rotate was running when
   *  pointOfView() fires, that delta is applied on the very next frame and
   *  drags the camera off target. Measured 0.085 degrees of longitude — 7 km —
   *  which is enough to land outside a city bbox and report "no 3D city here".
   *  Calling update() with the drivers off consumes and zeroes the delta. */
  const stillTheCamera = useCallback(() => {
    const c = globeRef.current?.controls?.();
    if (!c) return;
    c.autoRotate = false;
    c.enableDamping = false;
    try { c.update(); } catch {}
  }, []);

  /** Fly the orbit camera to a region's landmark, then walk it. The landmark
   *  is a data row on the region (`LOK_REGIONS`), so "take me to Times Square"
   *  needs no special case for Times Square. */
  const flyToRegion = useCallback((region) => {
    const globe = globeRef.current;
    if (!globe || !region) return;
    const to = region.landmark || { lat: (region.bbox[0] + region.bbox[2]) / 2, lng: (region.bbox[1] + region.bbox[3]) / 2 };
    setStreetError('');
    setStreetInfo(null);
    setRotating(false);
    stillTheCamera();
    globe.pointOfView({ lat: to.lat, lng: to.lng, altitude: 0.16 }, 1200);
    // Enter after the tween lands — entering mid-flight would build the scene
    // around wherever the camera happened to be passing over.
    setTimeout(() => { enterStreetViewRef.current?.(); }, 1300);
  }, [stillTheCamera]);

  const enterStreetViewRef = useRef(enterStreetView);
  useEffect(() => { enterStreetViewRef.current = enterStreetView; }, [enterStreetView]);

  const stepStreetView = useCallback((dir) => {
    streetRef.current?.walk(6 * dir);
  }, []);

  useEffect(() => { streetRef.current?.setAmbient(ambientMotion); }, [ambientMotion]);
  useEffect(() => () => { try { streetRef.current?.dispose(); } catch {} }, []);

  // Drag-to-look, mouse and touch alike. Only attached while street mode is on.
  useEffect(() => {
    if (!streetViewOn) return;
    const el = containerRef.current;
    if (!el) return;
    const SENS = 0.005;
    const onDown = e => {
      svDraggingRef.current = true;
      svLastPtrRef.current = { x: e.clientX, y: e.clientY };
      try { el.setPointerCapture(e.pointerId); } catch {}
    };
    const onMove = e => {
      if (!svDraggingRef.current) return;
      const dx = e.clientX - svLastPtrRef.current.x, dy = e.clientY - svLastPtrRef.current.y;
      svLastPtrRef.current = { x: e.clientX, y: e.clientY };
      // Pitch is clamped inside the scene, not here — one place, so a second
      // caller can never look through the pavement.
      streetRef.current?.look(-dx * SENS, -dy * SENS);
    };
    const onUp = e => {
      svDraggingRef.current = false;
      try { el.releasePointerCapture(e.pointerId); } catch {}
    };
    const onResize = () => streetRef.current?.resize();
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    window.addEventListener('resize', onResize);
    return () => {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      window.removeEventListener('resize', onResize);
    };
  }, [streetViewOn]);

  const streetViewOnRef = useRef(streetViewOn);
  useEffect(() => { streetViewOnRef.current = streetViewOn; }, [streetViewOn]);

  useEffect(() => {
    if (!globeRef.current || !globeReady) return;
    // Only steer the camera when the device is actually tilted. Driving
    // pointOfView() unconditionally fought the user's own OrbitControls —
    // every drag-to-rotate and pinch-to-zoom was snapped back on the next
    // update, which on a phone arrives ~60x/sec.
    const gx = gyroMotion.gamma || 0, gy = gyroMotion.beta || 0;
    if (gx === 0 && gy === 0) return;
    // Street View re-derives the camera from svEyePosRef every frame and
    // has no `baseLatitude`/`baseLongitude` concept at all — pointOfView()
    // here would yank the camera back to orbiting the globe centre out from
    // under it. And a recent manual drag/pinch/wheel (tracked via the
    // OrbitControls 'start' listener above) means the user is actively
    // steering; snapping lat/lng back toward this effect's fixed anchor a
    // moment later reads as "the map won't let me navigate," which is
    // exactly the bug the altitude-preserving fix above already solved for
    // zoom specifically — this is the same fight over position instead.
    if (streetViewOnRef.current) return;
    if (Date.now() - lastManualInteractionRef.current < 2500) return;
    const baseLongitude = 0;
    const baseLatitude = 20;
    cameraRotationRef.current = {
      longitude: baseLongitude + gx * 0.3,
      latitude: baseLatitude - gy * 0.2
    };
    // Preserve whatever altitude the user has zoomed to — hard-coding 2.5
    // here is what made pinch-to-zoom impossible while gyro was running.
    const currentAltitude = globeRef.current.pointOfView()?.altitude ?? 2.5;
    globeRef.current.pointOfView({
      lat: cameraRotationRef.current.latitude,
      lng: cameraRotationRef.current.longitude,
      altitude: currentAltitude
    });
  }, [gyroMotion, globeReady]);

  // Portalled to <body>. The app root carries `filter` (Night Shift) and
  // `animation` (quake) at times, and either one makes that element the
  // containing block for position:fixed descendants — which traps this modal
  // inside the page instead of the viewport. Rendering into body sidesteps
  // every ancestor stacking context, transform and filter.
  return createPortal((
    <div style={{
      position: 'fixed', inset: 0, zIndex: 95,
    }}>
      {/* Border frame. Must be its own overlay rather than an inset shadow on
          the wrapper: the backdrop and the globe canvas are both inset:0
          children with their own backgrounds, so they paint straight over any
          shadow drawn on the parent. Themed off T.accent, so it recolours with
          every theme change. */}
      {frameMode !== 'off' && (
        <div aria-hidden="true" style={{
          position: 'absolute', inset: 0, zIndex: 4, pointerEvents: 'none',
          border: `${frameMode === 'glow' ? 3 : 2}px solid ${T.accent}`,
          boxShadow: frameMode === 'glow'
            ? `inset 0 0 30px 8px ${T.accent}66, 0 0 24px 4px ${T.accent}88`
            : 'none',
          transition: 'box-shadow .35s ease, border-color .35s ease',
        }} />
      )}
      {/* Backdrop — a generated starfield instead of a flat fill, so the
          "you're in a simulated space" feel is present the instant World
          opens, through the loading spinner and any error/retry state, not
          just once the globe itself has finished loading. */}
      <div
        onClick={onClose}
        style={{
          position: 'absolute',
          inset: 0,
          background: `${skinDef.backgroundColor || '#000011'} url(${starfieldUrl}) repeat`,
          cursor: 'pointer',
          zIndex: 0,
        }}
      />

      {/* Globe container */}
      <div
        ref={containerRef}
        onClick={handleGlobeTap}
        style={{
          position: 'absolute',
          inset: 0,
          zIndex: 1,
          width: '100%',
          height: '100%',
          overflow: 'hidden',
        }}
      />

      {/* Loading / error state — the globe area used to just stay silently
          blank on a slow connection or failed chunk load, with no feedback
          at all and no way to retry. */}
      {status !== 'ready' && (
        <div style={{
          position: 'absolute', inset: 0, zIndex: 1,
          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
          gap: 14, color: '#fff', textAlign: 'center', padding: 24,
        }}>
          {status === 'loading' ? (
            <>
              <div style={{
                width: 44, height: 44, borderRadius: '50%',
                border: '3px solid rgba(255,255,255,0.25)', borderTopColor: '#fff',
                animation: 'lokspin 0.8s linear infinite',
              }} />
              <div style={{ fontSize: 14, fontWeight: 600, opacity: 0.85 }}>Loading globe…</div>
              <style>{`@keyframes lokspin{to{transform:rotate(360deg)}}`}</style>
            </>
          ) : (
            <>
              <div style={{ fontSize: 32 }}>🌐</div>
              {/* Selectable + tappable-to-copy: this is the only way an error
                  is readable on a phone, where there is no console. */}
              <div
                onClick={() => { try { navigator.clipboard?.writeText(errorMsg || ''); } catch {} }}
                style={{
                  fontSize: 12, fontWeight: 600, maxWidth: 300, opacity: 0.95,
                  fontFamily: 'ui-monospace, Menlo, monospace', lineHeight: 1.45,
                  background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.25)',
                  borderRadius: 8, padding: '10px 12px', userSelect: 'text',
                  WebkitUserSelect: 'text', cursor: 'copy', wordBreak: 'break-word',
                }}
              >
                {errorMsg || "Couldn't load the globe."}
              </div>
              <div style={{ fontSize: 11, opacity: 0.6 }}>tap the message to copy it</div>
              <button
                onClick={() => {
                  // Retrying the import is pointless when the chunk 404s
                  // because a new deploy replaced it — the URL is dead, and
                  // every retry fails identically. Reload onto the current
                  // build instead. Falls through to a plain retry for genuine
                  // transient failures (a dropped connection mid-download).
                  if (isChunkLoadError({ message: errorMsg }) && reloadForNewBuild('World retry')) return;
                  setRetryKey(k => k + 1);
                }}
                style={{
                  background: '#fff', color: '#111', border: 'none', borderRadius: 8,
                  padding: '8px 20px', fontSize: 14, fontWeight: 700, cursor: 'pointer',
                }}
              >
                Retry
              </button>
            </>
          )}
        </div>
      )}

      <style>{`
        .lok-glass-btn { transition: transform .18s cubic-bezier(.34,1.56,.64,1), background .2s ease; }
        .lok-glass-btn:active:not(:disabled) { transform: scale(0.86); background: rgba(255,255,255,.32) !important; }
        .lok-glass-btn:disabled { cursor: default; }
        .lok-icon-btn { transition: transform .15s ease, background .2s ease; }
        .lok-icon-btn:active { transform: scale(0.88); }
        .lok-chip-scroll::-webkit-scrollbar { display: none; }
      `}</style>

      {/* Top-left: title only, low-opacity anchor when UI is hidden. */}
      <div style={{
        position: 'absolute',
        top: 'calc(16px + var(--lok-top,env(safe-area-inset-top,0px)))', left: 14,
        zIndex: 3, display: 'flex', flexDirection: 'column', gap: 8,
        pointerEvents: 'none',
      }}>
        <div style={{
          padding: '9px 14px', borderRadius: 999,
          background: 'rgba(255,255,255,0.10)',
          backdropFilter: 'blur(18px) saturate(180%)', WebkitBackdropFilter: 'blur(18px) saturate(180%)',
          border: '1px solid rgba(255,255,255,0.35)',
          color: T.paper, fontSize: 16, fontWeight: 800, letterSpacing: '-0.01em',
          display: 'flex', alignItems: 'center', gap: 7, width: 'fit-content',
          opacity: uiVisible ? 1 : 0.28,
          transition: 'opacity .35s ease',
        }}>
          <span style={{ width: 7, height: 7, borderRadius: '50%', background: T.accent, flexShrink: 0 }} />
          🌍 LokWorld
        </div>

        {/* Status chips — privacy + buildings feedback, grouped right under
            the title instead of scattered across the screen. */}
        <div className="lok-chip-scroll" style={{
          display: 'flex', flexDirection: 'column', gap: 6,
          opacity: uiVisible ? 1 : 0, pointerEvents: uiVisible ? 'auto' : 'none',
          transition: 'opacity .35s ease', maxWidth: 230,
        }}>
          <div style={{
            padding: '5px 11px', borderRadius: 999, width: 'fit-content',
            background: 'rgba(0,0,0,.35)', border: '1px solid rgba(255,255,255,.3)',
            color: '#fff', fontSize: 10.5, fontWeight: 700, backdropFilter: 'blur(6px)',
          }}>
            🔒 Everyone
          </div>
          {activeRegion && (
            <div style={{
              padding: '5px 11px', borderRadius: 999, width: 'fit-content',
              background: 'rgba(0,0,0,.4)', border: `1px solid ${T.alt || T.accent}88`,
              color: '#fff', fontSize: 10.5, fontWeight: 700, backdropFilter: 'blur(6px)',
            }}>
              📍 {activeRegion.name}{activeRegion.synthetic ? ' · test city' : ''}
            </div>
          )}
          {buildingsOn && (buildingsLoading || buildingsError || buildingsCount > 0) && (
            <div style={{
              padding: '5px 11px', borderRadius: 12, width: 'fit-content', maxWidth: 220,
              background: 'rgba(0,0,0,.4)', border: `1px solid ${buildingsError ? '#E85D5D' : T.accent}88`,
              color: '#fff', fontSize: 10, fontWeight: 700, lineHeight: 1.4, backdropFilter: 'blur(6px)',
            }}>
              {buildingsLoading ? '🏢 loading buildings…' : buildingsError ? `🏢 ${buildingsError}` : `🏢 ${buildingsCount} building${buildingsCount === 1 ? '' : 's'} loaded`}
            </div>
          )}
          {/* "No 3D city here yet" is a dead end unless it says where the
              nearest one is and offers to take you. Tapping flies straight to
              the region's landmark and re-enters street mode there. */}
          {streetError && !streetViewOn && (
            <button
              onClick={() => { if (streetInfo?.nearest) flyToRegion(streetInfo.nearest); }}
              disabled={!streetInfo?.nearest}
              style={{
                textAlign: 'left', padding: '7px 12px', borderRadius: 12, maxWidth: 250,
                background: 'rgba(0,0,0,.55)', border: `1px solid ${T.accent}`,
                color: '#fff', fontSize: 10.5, fontWeight: 700, lineHeight: 1.45,
                backdropFilter: 'blur(6px)', cursor: streetInfo?.nearest ? 'pointer' : 'default',
              }}
            >
              🏙 {streetError}
            </button>
          )}
          {devMode && (
            <div style={{
              padding: '6px 11px', borderRadius: 10, width: 'fit-content', maxWidth: 200,
              background: 'rgba(0,0,0,.4)', border: `1px dashed ${T.accent}`,
              color: '#fff', fontSize: 10, fontWeight: 700, backdropFilter: 'blur(6px)',
            }}>
              🛠 Dev: tap the globe to move your pin
            </div>
          )}
        </div>
      </div>

      {/* Top-right: icon-only cluster — border style, hide UI, close. */}
      <div style={{
        position: 'absolute',
        top: 'calc(16px + var(--lok-top,env(safe-area-inset-top,0px)))', right: 14,
        zIndex: 3, display: 'flex', alignItems: 'center', gap: 8,
      }}>
        <button
          className="lok-icon-btn"
          onClick={() => setFrameMode(m => (m === 'line' ? 'glow' : m === 'glow' ? 'off' : 'line'))}
          aria-label={`Border: ${frameMode}. Tap to change.`}
          title={`Border: ${frameMode}`}
          style={{
            width: 36, height: 36, borderRadius: '50%', flexShrink: 0,
            background: frameMode === 'off' ? 'rgba(255,255,255,0.10)' : T.accent,
            border: `1px solid ${frameMode === 'off' ? 'rgba(255,255,255,.35)' : T.accent}`,
            backdropFilter: 'blur(18px) saturate(180%)', WebkitBackdropFilter: 'blur(18px) saturate(180%)',
            color: frameMode === 'off' ? '#fff' : T.onAccent, fontSize: 14,
            display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
            opacity: uiVisible ? 1 : 0, pointerEvents: uiVisible ? 'auto' : 'none',
            transition: 'opacity .35s ease',
          }}
        >
          {frameMode === 'line' ? '▢' : frameMode === 'glow' ? '✧' : '▢'}
        </button>
        <button
          className="lok-icon-btn"
          onClick={() => setUiVisible(v => !v)}
          aria-label={uiVisible ? 'Hide map UI' : 'Show map UI'}
          title={uiVisible ? 'Hide UI' : 'Show UI'}
          style={{
            width: 36, height: 36, borderRadius: '50%', flexShrink: 0,
            background: 'rgba(255,255,255,0.10)', border: '1px solid rgba(255,255,255,.35)',
            backdropFilter: 'blur(18px) saturate(180%)', WebkitBackdropFilter: 'blur(18px) saturate(180%)',
            color: '#fff', fontSize: 14, display: 'flex', alignItems: 'center', justifyContent: 'center',
            cursor: 'pointer', transition: 'opacity .35s ease, transform .35s ease',
            // Always reachable — the same triple-tap gesture that hides the
            // UI is also how it comes back, so this can never strand anyone.
            opacity: uiVisible ? 1 : 0.28,
          }}
        >
          {uiVisible ? '👁' : '👁‍🗨'}
        </button>
        <button
          className="lok-icon-btn"
          onClick={onClose}
          aria-label="Close LokWorld"
          title="Close"
          style={{
            width: 36, height: 36, borderRadius: '50%', flexShrink: 0,
            background: 'rgba(255,255,255,0.10)', border: '1px solid rgba(255,255,255,.35)',
            backdropFilter: 'blur(18px) saturate(180%)', WebkitBackdropFilter: 'blur(18px) saturate(180%)',
            color: '#fff', fontSize: 14, display: 'flex', alignItems: 'center', justifyContent: 'center',
            cursor: 'pointer',
            opacity: uiVisible ? 1 : 0, pointerEvents: uiVisible ? 'auto' : 'none',
            transition: 'opacity .35s ease',
          }}
        >
          ✕
        </button>
      </div>

      {/* Post preview card — floats just above the bottom drawer. */}
      {selectedPost && (
        <div style={{
          position: 'absolute',
          bottom: `calc(${streetViewOn ? 118 : 210}px + var(--lok-bottom,env(safe-area-inset-bottom,0px)))`,
          left: 14, right: 14,
          background: T.card,
          border: `2px solid ${T.accent}`,
          borderRadius: 14,
          padding: 14,
          zIndex: 2,
          color: T.ink,
          boxShadow: '0 8px 24px rgba(0,0,0,.35)',
          opacity: uiVisible ? 1 : 0, pointerEvents: uiVisible ? 'auto' : 'none',
          transition: 'opacity .35s ease, bottom .25s ease',
        }}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4 }}>
            📍 {selectedPost.location_name || 'Unknown location'}
          </div>
          <div style={{ fontSize: 12, opacity: 0.8 }}>
            {selectedPost.latitude?.toFixed(4)}, {selectedPost.longitude?.toFixed(4)}
          </div>
          {selectedPost.author && (
            <div style={{ fontSize: 12, marginTop: 8, opacity: 0.7 }}>
              by {selectedPost.author}
            </div>
          )}
        </div>
      )}

      {/* OpenStreetMap attribution. ODbL requires this wherever the derived
          geometry is displayed. It deliberately does NOT fade out with the rest
          of the chrome on triple-tap: a licence obligation is not decoration.
          Sits above the drawer so it is never covered. */}
      {(buildingsCount > 0 || activeRegion) && (
        <div aria-label="Map data attribution" style={{
          position: 'absolute', left: 14,
          bottom: `calc(${streetViewOn ? 74 : 196}px + var(--lok-bottom,env(safe-area-inset-bottom,0px)))`,
          zIndex: 4, pointerEvents: 'none',
          padding: '3px 8px', borderRadius: 6,
          background: 'rgba(0,0,0,.45)', color: 'rgba(255,255,255,.85)',
          fontSize: 9.5, fontWeight: 600, letterSpacing: '.01em',
          backdropFilter: 'blur(4px)',
        }}>
          {OSM_ATTRIBUTION}
        </div>
      )}

      {/* Bottom drawer — everything else, consolidated into one frosted
          sheet along the thumb-reachable bottom edge instead of scattered
          floating clusters. Street View swaps the drawer's content for its
          own walk/look controls rather than adding a second panel. Always
          reachable while Street View is on (its exit control lives here),
          same as the eye toggle above. */}
      <div style={{
        position: 'absolute',
        left: 0, right: 0, bottom: 0, zIndex: 3,
        borderRadius: '22px 22px 0 0',
        padding: `10px 16px calc(14px + var(--lok-bottom,env(safe-area-inset-bottom,0px)))`,
        display: 'flex', flexDirection: 'column', gap: 12,
        background: 'rgba(255,255,255,0.10)',
        backdropFilter: 'blur(18px) saturate(180%)', WebkitBackdropFilter: 'blur(18px) saturate(180%)',
        borderTop: '1px solid rgba(255,255,255,0.35)',
        boxShadow: '0 -8px 32px rgba(0,0,0,.28)',
        opacity: (uiVisible || streetViewOn) ? 1 : 0,
        pointerEvents: (uiVisible || streetViewOn) ? 'auto' : 'none',
        transform: (uiVisible || streetViewOn) ? 'translateY(0)' : 'translateY(12px)',
        transition: 'opacity .35s ease, transform .35s ease',
      }}>
        <div style={{ width: 36, height: 4, borderRadius: 99, background: 'rgba(255,255,255,.35)', margin: '0 auto' }} />

        {streetViewOn ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button
              className="lok-glass-btn"
              onClick={exitStreetView}
              aria-label="Exit Street View"
              title="Exit Street View"
              style={{
                width: 40, height: 40, borderRadius: '50%', flexShrink: 0,
                background: 'rgba(255,120,120,.35)', border: '1px solid rgba(255,255,255,.5)',
                color: '#fff', fontSize: 16, display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              🚪
            </button>
            <button
              className="lok-glass-btn"
              onClick={() => stepStreetView(-1)}
              aria-label="Step back"
              title="Step back"
              style={{
                width: 40, height: 40, borderRadius: '50%', flexShrink: 0,
                background: 'rgba(255,255,255,.16)', border: '1px solid rgba(255,255,255,.5)',
                color: '#fff', fontSize: 17, display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              ◀
            </button>
            <button
              className="lok-glass-btn"
              onClick={() => stepStreetView(1)}
              aria-label="Step forward"
              title="Step forward"
              style={{
                width: 40, height: 40, borderRadius: '50%', flexShrink: 0,
                background: 'rgba(255,255,255,.16)', border: '1px solid rgba(255,255,255,.5)',
                color: '#fff', fontSize: 17, display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              ▶
            </button>
            <button
              className="lok-glass-btn"
              onClick={() => setAmbientMotion(v => !v)}
              aria-pressed={ambientMotion}
              aria-label={ambientMotion ? 'Turn ambient motion off' : 'Turn ambient motion on'}
              title={ambientMotion ? 'Traffic and clouds: on' : 'Traffic and clouds: off'}
              style={{
                height: 32, borderRadius: 999, flexShrink: 0, padding: '0 11px',
                background: ambientMotion ? 'rgba(255,255,255,.34)' : 'rgba(255,255,255,.14)',
                border: '1px solid rgba(255,255,255,.5)',
                color: '#fff', fontSize: 11, fontWeight: 700, cursor: 'pointer',
              }}
            >
              {ambientMotion ? '🚗 Live' : '🚗 Still'}
            </button>
            <span style={{ color: '#fff', fontSize: 11, fontWeight: 700, opacity: 0.8, flex: 1, minWidth: 0 }}>
              {streetInfo?.region
                ? `${streetInfo.region.name} · ${streetInfo.buildings} buildings · ${streetInfo.quality.label}`
                : 'drag to look around'}
            </span>
          </div>
        ) : (<>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.08em', color: 'rgba(255,255,255,.5)', width: 64, flexShrink: 0 }}>Navigate</span>
            <button
              className="lok-glass-btn"
              onClick={flyToMe}
              disabled={!userLocation || flying}
              aria-label="Fly to my location"
              title={userLocation ? 'Fly to me' : 'Location unavailable'}
              style={{
                flex: 1, height: 42, borderRadius: 999,
                background: T.accent, border: `1px solid ${T.accent}`,
                color: T.onAccent, fontSize: 12.5, fontWeight: 700,
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                cursor: userLocation ? 'pointer' : 'default', opacity: userLocation ? 1 : 0.4,
              }}
            >
              {flying ? '⏳' : '🎯'} Fly to me
            </button>
            <button
              className="lok-glass-btn"
              onClick={() => setRotating(r => !r)}
              aria-label={rotating && !flying ? 'Pause globe rotation' : 'Resume globe rotation'}
              title={rotating && !flying ? 'Pause rotation' : 'Resume rotation'}
              style={{
                width: 42, height: 42, borderRadius: '50%', flexShrink: 0,
                background: 'rgba(255,255,255,.16)', border: '1px solid rgba(255,255,255,.5)',
                color: '#fff', fontSize: 15, display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              {rotating && !flying ? '⏸' : '▶'}
            </button>
            <button
              className="lok-glass-btn"
              onClick={enterStreetView}
              aria-label="Enter Street View — look around and up at buildings from ground level"
              title="Street View"
              style={{
                width: 42, height: 42, borderRadius: '50%', flexShrink: 0,
                background: 'rgba(255,255,255,.16)', border: '1px solid rgba(255,255,255,.5)',
                color: '#fff', fontSize: 15, display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              🚶
            </button>
          </div>

          {/* "Speed" used to label this whole row, which also contained the
              tilt control, the buildings toggle and the buildings reload — the
              label described only its first child. Split into Look (camera)
              and City (what is on the ground). */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.08em', color: 'rgba(255,255,255,.5)', width: 64, flexShrink: 0 }}>Look</span>
            <input
              type="range" min="0" max="3" step="0.1" value={rotateSpeed}
              onChange={e => setRotateSpeed(+e.target.value)}
              aria-label="Globe rotation speed"
              style={{ flex: 1, accentColor: T.accent }}
            />
            <button
              className="lok-glass-btn"
              onClick={cycleTilt}
              aria-label={`Camera angle: ${tiltLabel}. Tap to change.`}
              title={`View angle: ${tiltLabel} — tap to cycle`}
              style={{
                height: 32, borderRadius: 999, flexShrink: 0, padding: '0 12px',
                background: 'rgba(255,255,255,.16)', border: '1px solid rgba(255,255,255,.5)',
                color: '#fff', fontSize: 11, fontWeight: 700,
                display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer',
              }}
            >
              📐 {tiltLabel}
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.08em', color: 'rgba(255,255,255,.5)', width: 64, flexShrink: 0 }}>City</span>
            <button
              className="lok-glass-btn"
              onClick={enterStreetView}
              aria-label="Walk the streets in 3D"
              title="Walk the streets in 3D"
              style={{
                flex: 1, height: 36, borderRadius: 999,
                background: T.accent, border: `1px solid ${T.accent}`,
                color: T.onAccent, fontSize: 12, fontWeight: 700,
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                cursor: 'pointer',
              }}
            >
              🏙 Walk here
            </button>
            <button
              className="lok-glass-btn"
              onClick={() => setBuildingsOn(v => !v)}
              disabled={buildingsLoading}
              aria-pressed={buildingsOn}
              aria-label={buildingsOn ? 'Hide 3D buildings' : 'Show 3D buildings (experimental)'}
              title={buildingsOn ? 'Hide 3D buildings' : 'Show 3D buildings — loads for wherever you\'re currently looking'}
              style={{
                width: 32, height: 32, borderRadius: '50%', flexShrink: 0,
                background: buildingsOn ? 'rgba(255,255,255,.34)' : 'rgba(255,255,255,.16)',
                border: '1px solid rgba(255,255,255,.5)',
                color: '#fff', fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              {buildingsLoading ? '⏳' : '🏢'}
            </button>
            {buildingsOn && (
              <button
                className="lok-glass-btn"
                onClick={() => loadBuildings()}
                disabled={buildingsLoading}
                aria-label="Reload buildings for the current view"
                title="Reload buildings here"
                style={{
                  width: 28, height: 28, borderRadius: '50%', flexShrink: 0,
                  background: 'rgba(255,255,255,.16)', border: '1px solid rgba(255,255,255,.5)',
                  color: '#fff', fontSize: 11, display: 'flex', alignItems: 'center', justifyContent: 'center',
                  cursor: 'pointer',
                }}
              >
                ↻
              </button>
            )}
          </div>

          {status === 'ready' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.08em', color: 'rgba(255,255,255,.5)', width: 56, flexShrink: 0 }}>Map</span>
              <div className="lok-chip-scroll" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
                {/* 3D City leads — it is what this screen is actually for and
                    what the user asked to be first. Then the real map sources,
                    which are what make zoom detail and extrusion possible.
                    Skin is a flat decorative texture with no geographic tiles,
                    so picking it opts OUT of all of that: it goes last. */}
                {[{ id: '__3d', name: '🏙 3D City' },
                  ...GLOBE_CONFIG.tileLayerOptions.map(o => ({ id: o.id, name: o.name })),
                  { id: null, name: '✨ Skin' }]
                  .map(opt => {
                    const active = opt.id === '__3d' ? streetViewOn : tileSource === opt.id;
                    return (
                      <button
                        key={opt.id || 'skin'}
                        onClick={() => {
                          if (opt.id === '__3d') { enterStreetView(); return; }
                          setTileSource(opt.id);
                        }}
                        style={{
                          flexShrink: 0,
                          background: active ? T.alt || T.accent : 'rgba(255,255,255,0.14)',
                          color: active ? T.onAccent : '#fff',
                          border: `1px solid ${active ? (T.alt || T.accent) : 'rgba(255,255,255,0.35)'}`,
                          borderRadius: 999, padding: '7px 13px',
                          fontSize: 11.5, fontWeight: 700, cursor: 'pointer',
                        }}
                      >
                        {opt.name}
                      </button>
                    );
                  })}
              </div>
            </div>
          )}
        </>)}
      </div>
    </div>
  ), document.body);
}
