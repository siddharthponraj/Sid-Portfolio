import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Canvas, invalidate, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { useTheme } from '../theme';
import { hasGpu } from '../webgl';
import Icon from './Icon';

type ProjectModelProps = {
  slug: string;
  label: string;
  dragHint: string;
  loadingLabel: string;
  /** Initial Y rotation in radians so each diorama starts on its best hero angle. */
  initialYaw?: number;
  /** Shown via the 3D / Details toggle. */
  details: ReactNode;
  view3dLabel: string;
  viewDetailsLabel: string;
  fullscreenLabel: string;
  exitFullscreenLabel: string;
};

type OrbitState = {
  yaw: number;
  pitch: number;
  velYaw: number;
  velPitch: number;
  dragging: boolean;
  lastX: number;
  lastY: number;
  interacted: boolean;
};

const DEFAULT_YAW = -0.36;
const DEFAULT_PITCH = 0.1;
const MIN_PITCH = -0.35;
const MAX_PITCH = 0.52;
const TARGET_SIZE = 1.78;
const CAMERA_DIR = new THREE.Vector3(0, 0.3, 1).normalize();
/** Share of the frame the model may fill. */
const FRAME_FILL = 0.9;

// Hero 3/4 angles matched to each Blender model's strongest silhouette.
const HERO_YAW: Record<string, number> = {
  'hexigo-erp': -0.52,
  'hexigo-crm': -0.32,
  'hex-attendance': -0.30,
  'plant-disease': -0.44,
  'ai-compiler': -0.30,
  'path-to-peace': -0.38,
  'forest-fire': -0.48,
  useapp: 0.3,
};

/** 2 = full, 1 = lighter, 0 = frames only while dragging, and no shadows on the next cards. */
type Quality = 0 | 1 | 2;

const device = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };

/** Without a GPU or with Data Saver on, visitors keep the still image. */
const canRender3d = hasGpu && !device.connection?.saveData;

/** Shared, so once one card proves too heavy the next ones start lighter. */
let sharedQuality: Quality =
  device.hardwareConcurrency <= 4 || (device.deviceMemory ?? 8) <= 4 || matchMedia('(pointer: coarse)').matches ? 1 : 2;

/** Models load one after another so several cards never decode and compile at once. */
let loadQueue: Promise<void> = Promise.resolve();

/** Cards near each other start their WebGL contexts one by one: together they would freeze the page. */
let nextStart = 0;

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function disposeObject(root: THREE.Object3D) {
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    obj.geometry.dispose();
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    mats.forEach((mat) => {
      for (const value of Object.values(mat)) {
        if (value instanceof THREE.Texture) value.dispose();
      }
      mat.dispose();
    });
  });
}

/** Closest camera distance that keeps a box of these half extents in frame at this rotation. */
function fitDistance(half: THREE.Vector3, yaw: number, pitch: number, fov: number, aspect: number) {
  const tanY = Math.tan(THREE.MathUtils.degToRad(fov / 2)) * FRAME_FILL;
  const tanX = tanY * aspect;
  const elevation = Math.asin(CAMERA_DIR.y) + pitch;
  let distance = 0;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const x = sx * half.x * Math.cos(yaw) + sz * half.z * Math.sin(yaw);
        const z = sz * half.z * Math.cos(yaw) - sx * half.x * Math.sin(yaw);
        const y = sy * half.y;
        const towards = y * Math.sin(elevation) + z * Math.cos(elevation);
        const up = y * Math.cos(elevation) - z * Math.sin(elevation);
        distance = Math.max(distance, towards + Math.abs(x) / tanX, towards + Math.abs(up) / tanY);
      }
    }
  }
  return distance;
}

/**
 * Studio reflections worked out ahead of time, because doing it in the browser froze slow devices for
 * about 0.4 s. studio.bin is PMREMGenerator.fromScene(new RoomEnvironment(), 0.04) from three 0.187:
 * cube levels 128 to 8 px, RGB9E5 texels, gzipped.
 */
let studioData: Promise<Uint32Array<ArrayBuffer>> | undefined;

function loadStudio() {
  studioData ??= fetch('assets/models/studio.bin')
    .then((res) => {
      if (!res.ok || !res.body) throw new Error(`studio.bin: ${res.status}`);
      return new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    })
    .then((buffer) => new Uint32Array(buffer))
    .catch((err) => {
      studioData = undefined;
      throw err;
    });
  return studioData;
}

function studioTexture(gl: THREE.WebGLRenderer, data: Uint32Array<ArrayBuffer>) {
  const cube = (faces: Uint32Array<ArrayBuffer>[], size: number) => {
    const texture = new THREE.CubeTexture(
      faces.map((face) => new THREE.DataTexture(face, size, size, THREE.RGBFormat, THREE.UnsignedInt5999Type)),
    );
    texture.format = THREE.RGBFormat;
    texture.type = THREE.UnsignedInt5999Type;
    return texture;
  };
  const levels: THREE.CubeTexture[] = [];
  // Only a perfect mirror reads the 256 px level, so it is the 128 px one doubled.
  const top = Array.from({ length: 6 }, (_, f) =>
    new Uint32Array(256 * 256).map((_v, i) => data[f * 128 * 128 + (i >> 9) * 128 + ((i & 255) >> 1)]),
  );
  let offset = 0;
  for (let size = 128; size >= 8; size /= 2) {
    const faces = Array.from({ length: 6 }, (_, f) => data.subarray(offset + f * size * size, offset + (f + 1) * size * size));
    levels.push(cube(faces, size));
    offset += size * size * 6;
  }
  const texture = cube(top, 256);
  texture.mipmaps = levels;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.needsUpdate = true;
  gl.initTexture(texture);
  // shortcut: three has no public way to load finished PMREMGenerator output, so once uploaded the
  // texture is marked as such by hand; recheck these three lines when upgrading three.
  texture.mipmaps = [256, 128, 64, 32, 16, 8].map((size) => ({ width: size, height: size })) as never;
  texture.isRenderTargetTexture = true;
  texture.isPMREMTexture = true;
  return texture;
}

function ModelScene({
  slug,
  orbit,
  reduced,
  onDemand,
  isDark,
  onProgress,
  onReady,
  onError,
  onSlow,
}: {
  slug: string;
  orbit: React.RefObject<OrbitState>;
  reduced: boolean;
  onDemand: boolean;
  isDark: boolean;
  onProgress: (percent: number) => void;
  onReady: () => void;
  onError: () => void;
  onSlow: () => void;
}) {
  const groupRef = useRef<THREE.Group>(null);
  const [root, setRoot] = useState<THREE.Object3D | null>(null);
  const [half, setHalf] = useState(() => new THREE.Vector3());
  const { gl, scene, camera, size, viewport, invalidate } = useThree();
  const swayTime = useRef(0);
  const distance = useRef(0);
  const pace = useRef({ frames: 0, time: 0 });

  useEffect(() => {
    let active = true;
    let studio: THREE.CubeTexture | undefined;
    const file = new THREE.FileLoader().setResponseType('arraybuffer');
    // The check makes the browser wait for every shader, which freezes slow devices.
    gl.debug.checkShaderErrors = import.meta.env.DEV;

    const load = async () => {
      if (!active) return;
      const studioReady = loadStudio();
      studioReady.catch(() => {}); // awaited below, unless the model itself fails first
      const data = await file.loadAsync(`assets/models/${slug}.glb`, ({ loaded, total }) => {
        if (active && total) onProgress(Math.min(99, Math.round((loaded / total) * 100)));
      });
      const reflections = await studioReady;
      if (!active) return;
      const { scene: model } = await new GLTFLoader()
        .setMeshoptDecoder(MeshoptDecoder)
        .parseAsync(data as ArrayBuffer, '');
      try {
        const box = new THREE.Box3().setFromObject(model);
        const extent = box.getSize(new THREE.Vector3());
        const scale = TARGET_SIZE / (Math.max(extent.x, extent.y, extent.z) || 1);
        model.position.copy(box.getCenter(new THREE.Vector3())).multiplyScalar(-scale);
        model.scale.setScalar(scale);

        if (active) {
          studio = studioTexture(gl, reflections);
          scene.environment = studio;
          await nextFrame();
        }

        const textures = new Set<THREE.Texture>();
        model.traverse((obj) => {
          if (!(obj instanceof THREE.Mesh)) return;
          // Flame and smoke cards would otherwise cast solid rectangles.
          obj.castShadow = !obj.material.transparent;
          obj.receiveShadow = true;
          for (const value of Object.values(obj.material)) if (value instanceof THREE.Texture) textures.add(value);
        });

        // Upload and compile ahead of the first frame, in small steps, so scrolling stays smooth.
        for (const texture of textures) {
          if (!active) break;
          // Keeps text on screens and paper readable at glancing angles.
          texture.anisotropy = gl.capabilities.getMaxAnisotropy();
          gl.initTexture(texture);
          await nextFrame();
        }
        if (active) {
          const giveUp = new Promise((resolve) => setTimeout(resolve, 4000));
          await Promise.race([gl.compileAsync(model, camera, scene), giveUp]);
        }
        if (!active) {
          disposeObject(model);
          return;
        }
        setHalf(extent.multiplyScalar(scale / 2));
        setRoot(model);
        // Fade in only after the heavy first frame has been drawn.
        await nextFrame();
        await nextFrame();
        if (active) onReady();
      } catch (err) {
        disposeObject(model);
        throw err;
      }
    };

    loadQueue = loadQueue.then(load).catch((err) => {
      if (!active) return;
      console.error(`Failed to load 3D model "${slug}":`, err);
      onError();
    });

    const canvas = gl.domElement;
    canvas.addEventListener('webglcontextlost', onError);
    return () => {
      active = false;
      file.abort();
      scene.environment = null;
      studio?.dispose();
      canvas.removeEventListener('webglcontextlost', onError);
    };
  }, [slug, gl, scene, camera, onProgress, onReady, onError]);

  useEffect(() => {
    return () => {
      if (root) disposeObject(root);
    };
  }, [root]);

  useEffect(() => {
    // Keep reflections subtle so metals/glass stay crisp without washing out matte colors.
    scene.environmentIntensity = isDark ? 0.34 : 0.22;
    invalidate();
  }, [scene, isDark, invalidate]);

  // Resizing a canvas clears it: redraw at once, or the card blinks for a frame.
  useLayoutEffect(() => {
    gl.render(scene, camera);
  }, [gl, scene, camera, size, viewport.dpr]);

  useFrame((state, delta) => {
    const g = groupRef.current;
    const o = orbit.current;
    if (!g || !o) return;
    const dt = Math.min(delta, 0.05);

    // Average over 40 frames; long gaps are a hidden tab, not a slow device.
    const p = pace.current;
    if (!onDemand && delta < 0.5) {
      p.frames += 1;
      p.time += delta;
      if (p.frames === 40) {
        if (p.time / p.frames > 1 / 28) onSlow();
        pace.current = { frames: 0, time: 0 };
      }
    }

    if (!o.dragging) {
      o.yaw += o.velYaw * dt;
      o.pitch += o.velPitch * dt;
      const damp = Math.exp(-5.5 * dt);
      o.velYaw *= damp;
      o.velPitch *= damp;
      o.pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, o.pitch));

      // Gentle idle turntable sway before the visitor grabs the model.
      if (!reduced && !onDemand && !o.interacted) {
        const base = HERO_YAW[slug] ?? DEFAULT_YAW;
        // Starts at the poster's angle, so the poster turns into the model without a jump.
        swayTime.current += dt;
        o.yaw = base + Math.sin(swayTime.current * 0.48) * 0.22;
      }
    }

    g.rotation.y = o.yaw;
    g.rotation.x = o.pitch;

    // Dolly with the rotation so long models fill the frame from every side without clipping.
    const { camera, size } = state;
    if (!(camera instanceof THREE.PerspectiveCamera)) return;
    const target = fitDistance(half, o.yaw, o.pitch, camera.fov, size.width / size.height);
    distance.current = distance.current ? THREE.MathUtils.damp(distance.current, target, 8, dt) : target;
    camera.position.copy(CAMERA_DIR).multiplyScalar(distance.current);
    camera.lookAt(0, 0, 0);

    const settling = Math.abs(o.velYaw) + Math.abs(o.velPitch) > 0.002 || Math.abs(distance.current - target) > 0.001;
    if (onDemand && settling) state.invalidate();
  });

  if (!root) return null;
  return (
    <group ref={groupRef}>
      <primitive object={root} />
      <mesh rotation-x={-Math.PI / 2} position-y={-half.y - 0.004} receiveShadow>
        <planeGeometry args={[8, 8]} />
        <shadowMaterial transparent opacity={0.22} />
      </mesh>
    </group>
  );
}

export default function ProjectModel({
  slug,
  label,
  dragHint,
  loadingLabel,
  initialYaw,
  details,
  view3dLabel,
  viewDetailsLabel,
  fullscreenLabel,
  exitFullscreenLabel,
}: ProjectModelProps) {
  const { theme } = useTheme();
  const reduced = useMemo(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    [],
  );
  const wrapRef = useRef<HTMLDivElement>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [inView, setInView] = useState(false);
  const [onScreen, setOnScreen] = useState(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(!canRender3d);
  const [progress, setProgress] = useState(0);
  const [posterDone, setPosterDone] = useState(false);
  const [quality, setQuality] = useState<Quality>(sharedQuality);
  // Fixed while a card is on view: switching shadows off mid-view would freeze and visibly change it.
  const [shadows, setShadows] = useState(sharedQuality > 0);
  const [fullscreen, setFullscreen] = useState(false);

  const startYaw = initialYaw ?? HERO_YAW[slug] ?? DEFAULT_YAW;
  const orbit = useRef<OrbitState>({
    yaw: startYaw,
    pitch: DEFAULT_PITCH,
    velYaw: 0,
    velPitch: 0,
    dragging: false,
    lastX: 0,
    lastY: 0,
    interacted: false,
  });

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const sync = () => {
      const popoverOpen = el.matches(':popover-open');
      // A closed popover is display: none, so the attribute only stays while it is open.
      if (!popoverOpen) el.popover = null;
      setFullscreen(popoverOpen || document.fullscreenElement === el);
    };
    document.addEventListener('fullscreenchange', sync);
    el.addEventListener('toggle', sync);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      el.removeEventListener('toggle', sync);
    };
  }, []);

  const toggleFullscreen = async () => {
    const el = wrapRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) {
      await document.exitFullscreen();
    } else if (el.matches(':popover-open')) {
      el.hidePopover();
    } else {
      // iPhone Safari lacks element fullscreen and embedded browsers may refuse or never answer:
      // fill the window from the top layer instead.
      const refused = new Promise((resolve) => setTimeout(resolve, 400));
      await Promise.race([el.requestFullscreen?.().catch(() => {}), refused]);
      if (document.fullscreenElement === el || !el.isConnected) return;
      el.popover = 'auto';
      el.showPopover();
    }
  };

  // Mount WebGL only when near the viewport so active contexts stay well below browser limits.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    let timer = 0;
    const io = new IntersectionObserver(
      ([entry]) => {
        clearTimeout(timer);
        // The short wait skips cards the visitor is only scrolling past.
        if (entry.isIntersecting) {
          nextStart = Math.max(performance.now() + 200, nextStart + 250);
          timer = window.setTimeout(() => setInView(true), nextStart - performance.now());
        } else setInView(false);
      },
      // Capable devices load further ahead and keep models longer, so the swap happens off screen.
      { rootMargin: sharedQuality === 2 ? '600px 0px' : '160px 0px' },
    );
    io.observe(el);
    const screenIo = new IntersectionObserver(([entry]) => setOnScreen(entry.isIntersecting));
    screenIo.observe(el);
    return () => {
      clearTimeout(timer);
      io.disconnect();
      screenIo.disconnect();
    };
  }, []);

  // Scrolled away: back to the poster, and a failed download gets another try next time.
  useEffect(() => {
    if (inView) return;
    setReady(false);
    setProgress(0);
    setFailed(!canRender3d);
    setQuality(sharedQuality);
    setShadows(sharedQuality > 0);
  }, [inView]);

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (failed) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    orbit.current.dragging = true;
    orbit.current.interacted = true;
    orbit.current.lastX = e.clientX;
    orbit.current.lastY = e.clientY;
    orbit.current.velYaw = 0;
    orbit.current.velPitch = 0;
    invalidate();
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const o = orbit.current;
    if (!o.dragging) return;
    const dx = e.clientX - o.lastX;
    const dy = e.clientY - o.lastY;
    o.lastX = e.clientX;
    o.lastY = e.clientY;
    const dYaw = dx * 0.011;
    const dPitch = dy * 0.008;
    o.yaw += dYaw;
    o.pitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, o.pitch + dPitch));
    o.velYaw = dYaw * 18;
    o.velPitch = dPitch * 14;
    invalidate();
  };

  const handlePointerUp = () => {
    orbit.current.dragging = false;
    invalidate();
  };

  const handleReady = useCallback(() => setReady(true), []);
  const handleError = useCallback(() => {
    setReady(false);
    setFailed(true);
  }, []);
  const handleSlow = useCallback(
    () =>
      setQuality((q) => {
        const lower = Math.max(0, q - 1) as Quality;
        sharedQuality = Math.min(sharedQuality, lower) as Quality;
        return lower;
      }),
    [],
  );

  const isDark = theme === 'dark';
  // The small poster goes first, so a slow connection never shows an empty card.
  const showLive3d = inView && posterDone && !failed;
  const posterSrc = `assets/models/${slug}.webp`;
  const onDemand = reduced || quality === 0 || !onScreen || showDetails;

  return (
    <div className="project-model-wrap" ref={wrapRef}>
      <div
        className={`project-model${ready ? ' is-ready' : ''}`}
        role="img"
        aria-label={label}
        aria-busy={showLive3d && !ready}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerUp}
      >
        <img
          src={posterSrc}
          alt=""
          className={`project-model-poster${posterDone ? '' : ' is-loading'}`}
          loading="lazy"
          draggable={false}
          onLoad={() => setPosterDone(true)}
          onError={() => setPosterDone(true)}
        />

        {showLive3d && (
          <div className="project-model-canvas">
            <Canvas
              dpr={quality === 2 ? [1.5, 2] : quality === 1 ? [1, 1.5] : 1}
              frameloop={onDemand ? 'demand' : 'always'}
              shadows="percentage"
              camera={{ fov: 28, near: 0.1, far: 40 }}
              gl={{
                antialias: true,
                alpha: true,
                // Neutral keeps brand and screen colours true; AgX washes them out.
                toneMapping: THREE.NeutralToneMapping,
                toneMappingExposure: isDark ? 0.96 : 0.92,
              }}
            >
              <hemisphereLight args={['#f6f8ff', isDark ? '#1a1b20' : '#a8a49c', isDark ? 0.20 : 0.24]} />
              <directionalLight
                key={quality}
                position={[3, 7.6, 4.4]}
                intensity={isDark ? 2.2 : 2}
                color="#fff8ee"
                castShadow={shadows}
                shadow-mapSize={quality === 2 ? [2048, 2048] : [1024, 1024]}
                shadow-bias={-0.0004}
                shadow-normalBias={0.012}
                shadow-radius={3}
              >
                <orthographicCamera attach="shadow-camera" args={[-2, 2, 2, -2, 1, 16]} />
              </directionalLight>
              <directionalLight position={[-4.2, 2.8, 3.0]} intensity={isDark ? 0.28 : 0.22} color="#dce8ff" />
              <directionalLight position={[-1.5, 4.0, -4.8]} intensity={isDark ? 1.8 : 0.8} color="#eef3ff" />
              <ModelScene
                slug={slug}
                orbit={orbit}
                reduced={reduced}
                onDemand={onDemand}
                isDark={isDark}
                onProgress={setProgress}
                onReady={handleReady}
                onError={handleError}
                onSlow={handleSlow}
              />
            </Canvas>
          </div>
        )}

        {!failed && (
          <span className="project-model-hint meta" aria-hidden="true">
            {ready ? dragHint : `${loadingLabel} ${progress}%`}
          </span>
        )}
      </div>

      <div className={`project-details-panel${showDetails ? ' is-open' : ''}`} inert={!showDetails}>
        {details}
      </div>

      {(!showDetails || fullscreen) && !failed && (
        <button
          type="button"
          className="project-model-fullscreen"
          aria-label={`${fullscreen ? exitFullscreenLabel : fullscreenLabel}: ${label}`}
          title={fullscreen ? exitFullscreenLabel : fullscreenLabel}
          onClick={toggleFullscreen}
        >
          <Icon name={fullscreen ? 'collapse' : 'expand'} />
        </button>
      )}

      <div className="project-view-toggle" role="tablist" aria-label={label}>
        <button
          type="button"
          role="tab"
          aria-selected={!showDetails}
          className={!showDetails ? 'is-active' : undefined}
          onClick={() => setShowDetails(false)}
        >
          {view3dLabel}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={showDetails}
          className={showDetails ? 'is-active' : undefined}
          onClick={() => setShowDetails(true)}
        >
          {viewDetailsLabel}
        </button>
      </div>
    </div>
  );
}
