import * as THREE from 'three/webgpu';

/** How a picture is taken: three-quarters from the front right, slightly from above. */
const VIEW = new THREE.Vector3(1, 0.75, 1.6).normalize();
const FOV = 28;

const half = new Float32Array(1);
const halfBits = new Uint32Array(half.buffer);
/** One IEEE half float as a number. */
function fromHalf(h: number) {
  const exponent = (h >> 10) & 0x1f, mantissa = h & 0x3ff, sign = h & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (mantissa / 1024);
  if (exponent === 31) return mantissa ? NaN : sign * Infinity;
  halfBits[0] = ((h & 0x8000) << 16) | ((exponent + 112) << 23) | (mantissa << 13);
  return half[0]!;
}

/** Khronos PBR Neutral, as the stage tone maps, then the sRGB curve: one linear colour as 0..255. */
function display(rgb: [number, number, number]) {
  let [r, g, b] = rgb;
  const low = Math.min(r, g, b), offset = low < 0.08 ? low - 6.25 * low * low : 0.04;
  r -= offset; g -= offset; b -= offset;
  const peak = Math.max(r, g, b), start = 0.76;
  if (peak >= start) {
    const d = 1 - start, top = 1 - (d * d) / (peak + d - start), k = top / peak;
    const fade = 1 - 1 / (0.15 * (peak - top) + 1);
    [r, g, b] = [r, g, b].map((c) => c * k * (1 - fade) + top * fade) as [number, number, number];
  }
  return [r, g, b].map((c) => {
    const v = Math.min(1, Math.max(0, c));
    return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
  });
}

/**
 * Persistent studio for piece thumbnails: reuses one scene, lights, RenderTarget and 2D canvas
 * across captures and serializes concurrent calls so two thumbnails never stomp each other's scene.
 */
export class PictureStudio {
  private readonly renderer: THREE.WebGPURenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.01, 100);
  private target: THREE.RenderTarget | null = null;
  private targetPx = 0;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private image: ImageData | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;
  private disposed = false;

  constructor(renderer: THREE.WebGPURenderer) {
    this.renderer = renderer;
    this.scene.environmentIntensity = 0.9;
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(2, 4, 3);
    this.scene.add(key, new THREE.HemisphereLight(0xffffff, 0x8a8478, 0.6));
  }

  capture(environment: THREE.Texture | null, piece: THREE.Object3D, px = 256): Promise<string> {
    const run = () => this.render(environment, piece, px);
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async render(environment: THREE.Texture | null, piece: THREE.Object3D, px: number): Promise<string> {
    if (this.disposed) throw new Error('The viewer is gone.');
    if (!this.target || this.targetPx !== px) {
      this.target?.dispose();
      this.target = new THREE.RenderTarget(px, px, { type: THREE.HalfFloatType, samples: 4 });
      this.targetPx = px;
      this.canvas = document.createElement('canvas');
      this.canvas.width = this.canvas.height = px;
      this.ctx = this.canvas.getContext('2d')!;
      this.image = new ImageData(px, px);
    }
    this.scene.environment = environment;
    this.scene.add(piece);
    piece.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(piece);
    const centre = box.getCenter(new THREE.Vector3());
    const radius = Math.max(0.05, box.getSize(new THREE.Vector3()).length() / 2);
    this.camera.near = radius / 50;
    this.camera.far = radius * 10;
    this.camera.updateProjectionMatrix();
    this.camera.position.copy(centre).addScaledVector(VIEW, (radius / Math.sin(THREE.MathUtils.degToRad(FOV / 2))) * 1.02);
    this.camera.lookAt(centre);
    const clear = this.renderer.getClearColor(new THREE.Color()), alpha = this.renderer.getClearAlpha(), previous = this.renderer.getRenderTarget();
    this.busy = true;
    try {
      this.renderer.setRenderTarget(this.target);
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.render(this.scene, this.camera);
      const raw = (await this.renderer.readRenderTargetPixelsAsync(this.target, 0, 0, px, px)) as Uint16Array;
      if (this.disposed) throw new Error('The viewer is gone.');
      // The WebGL backend reads rows from the bottom up.
      const flip = (this.renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend !== true;
      const image = this.image!;
      for (let y = 0; y < px; y++) {
        const row = flip ? px - 1 - y : y;
        for (let x = 0; x < px; x++) {
          const i = (row * px + x) * 4, o = (y * px + x) * 4;
          const a = Math.min(1, Math.max(0, fromHalf(raw[i + 3]!)));
          const [r, g, b] = display([0, 1, 2].map((c) => (a > 0 ? fromHalf(raw[i + c]!) / a : 0)) as [number, number, number]);
          image.data.set([r!, g!, b!, Math.round(a * 255)], o);
        }
      }
      this.ctx!.putImageData(image, 0, 0);
      return this.canvas!.toDataURL('image/webp', 0.85);
    } finally {
      this.busy = false;
      if (!this.disposed) {
        this.renderer.setRenderTarget(previous);
        this.renderer.setClearColor(clear, alpha);
      }
      this.scene.remove(piece);
      if (this.disposed) this.cleanup();
    }
  }

  dispose() {
    this.disposed = true;
    if (!this.busy) this.cleanup();
  }

  private cleanup() {
    this.target?.dispose();
    this.target = null;
    this.targetPx = 0;
    this.scene.environment = null;
    this.scene.clear();
    this.canvas = null;
    this.ctx = null;
    this.image = null;
  }
}

/**
 * A picture of one piece on a clear background, lit by `environment` and a key light, as a WebP
 * data URL. Renders with the stage's renderer into its own target, so the view on screen is untouched.
 */
export async function piecePicture(renderer: THREE.WebGPURenderer, environment: THREE.Texture | null, piece: THREE.Object3D, px = 256): Promise<string> {
  const studio = new PictureStudio(renderer);
  try {
    return await studio.capture(environment, piece, px);
  } finally {
    studio.dispose();
  }
}
