import { turnHue } from "@/lib/mood";
import type { MotionPattern, MotionSettings } from "@/lib/wallpapers";

/**
 * Draws an animated wallpaper: slow folds of colour, ordered-dithered between
 * the pattern's four colours, so the picture is made of nothing else.
 *
 * One pixel of the canvas is one dot of the dither, and the page scales the
 * canvas up (the Dot size setting). That is the look, and it is also why it costs so
 * little next to a video call: a full screen is about 200,000 pixels.
 *
 * Written here rather than taken from a shader package because the ready-made
 * ones we looked at carry licences this project cannot ship under.
 */

const VERTEX = "attribute vec2 at; void main() { gl_Position = vec4(at, 0.0, 1.0); }";

const FRAGMENT = `
precision highp float;
uniform vec2 size;
uniform float time;
uniform float scale;
uniform float distortion;
uniform float swirl;
uniform float grain;
uniform float intensity;
uniform float rotation;
uniform vec2 offset;
uniform vec3 colors[4];

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float folds(vec2 p) {
  return 0.62 * noise(p) + 0.28 * noise(p * 2.03 + 7.1) + 0.1 * noise(p * 4.1 + 3.7);
}
// The 8x8 Bayer threshold, built from the 2x2 one.
float bayer2(vec2 a) { a = floor(a); return fract(a.x / 2.0 + a.y * a.y * 0.75); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(vec2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }

void main() {
  // Measured from the middle, so scale, swirl and rotation all turn about it.
  vec2 q = (gl_FragCoord.xy - 0.5 * size) / size.y - offset;
  float angle = rotation + swirl * 6.0 * (1.0 - smoothstep(0.0, 1.1, length(q)));
  q = mat2(cos(angle), sin(angle), -sin(angle), cos(angle)) * q;
  // Well inside the noise: near its origin the hash repeats itself.
  vec2 p = q * scale + 11.0;
  float t = time * 0.05;
  vec2 bend = vec2(folds(p + vec2(t, -t * 0.6)), folds(p + vec2(5.2 - t * 0.7, 1.3 + t)));
  float value = folds(p + 4.8 * distortion * bend + vec2(-t * 0.4, t * 0.3));
  value = smoothstep(0.22, 0.78, value) * 3.0;
  float step_ = clamp(floor(value + mix(0.5, bayer8(gl_FragCoord.xy), grain)), 0.0, 3.0);
  vec3 color = step_ < 0.5 ? colors[0] : step_ < 1.5 ? colors[1] : step_ < 2.5 ? colors[2] : colors[3];
  color = mix(vec3(dot(color, vec3(0.2126, 0.7152, 0.0722))), color, intensity);
  gl_FragColor = vec4(color, 1.0);
}`;

/** The pattern's four colours, turned as far as its Colour setting says. */
export const patternColors = (pattern: MotionPattern, { hue }: MotionSettings) => pattern.colors.map((color) => turnHue(color, hue));

const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);

export interface MotionRenderer {
  /**
   * Draw one moment, at the canvas's current size. `clock` is how far the
   * pattern has drifted, with its speed already counted: were it plain time,
   * changing the speed would throw the picture somewhere else.
   */
  draw: (pattern: MotionPattern, settings: MotionSettings, clock: number) => void;
  dispose: () => void;
}

/** Null where the browser has no WebGL: the caller keeps its still colours. */
export function motionRenderer(canvas: HTMLCanvasElement): MotionRenderer | null {
  const gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, powerPreference: "low-power", preserveDrawingBuffer: true });
  if (!gl) return null;
  const program = gl.createProgram();
  if (!program) return null;
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(program, "at");
  gl.enableVertexAttribArray(at);
  gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const [size, time, scale, offset, rotation, colors] = [uniform("size"), uniform("time"), uniform("scale"), uniform("offset"), uniform("rotation"), uniform("colors")];
  const plain = (["distortion", "swirl", "grain", "intensity"] as const).map((key) => [key, uniform(key)] as const);
  return {
    draw(pattern, settings, clock) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(size, canvas.width, canvas.height);
      gl.uniform1f(time, clock);
      gl.uniform1f(scale, pattern.scale / settings.scale);
      gl.uniform2f(offset, settings.x, settings.y);
      gl.uniform1f(rotation, (settings.rotation * Math.PI) / 180);
      for (const [key, at] of plain) gl.uniform1f(at, settings[key]);
      gl.uniform3fv(colors, new Float32Array(patternColors(pattern, settings).flatMap(channels)));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    // Browsers keep only a handful of contexts, so this one is given back now.
    dispose: () => gl.getExtension("WEBGL_lose_context")?.loseContext(),
  };
}
