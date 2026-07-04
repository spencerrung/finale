// WebGL2 pipeline: particles are drawn additively into a persistence
// framebuffer (faded slightly each frame -> free luminous trails), then a
// composite pass draws sky gradient + twinkling stars + the scene + its
// rippling water reflection.

export interface Renderer {
  frame(view: Float32Array, count: number, time: number): void;
  resize(w: number, h: number): void;
}

const POINT_VS = `#version 300 es
layout(location=0) in vec3 a_pos_size; // x, y (px), size
layout(location=1) in vec3 a_color;
uniform vec2 u_res;
out vec3 v_color;
void main() {
  vec2 clip = (a_pos_size.xy / u_res) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  gl_PointSize = a_pos_size.z * 2.6;
  v_color = a_color;
}`;

const POINT_FS = `#version 300 es
precision mediump float;
in vec3 v_color;
out vec4 o;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float d2 = dot(p, p);
  float core = exp(-d2 * 5.0);
  float halo = exp(-d2 * 1.6) * 0.45;
  o = vec4(v_color * (core + halo), 1.0);
}`;

const QUAD_VS = `#version 300 es
out vec2 v_uv;
void main() {
  // fullscreen triangle
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FADE_FS = `#version 300 es
precision mediump float;
out vec4 o;
void main() { o = vec4(0.0, 0.0, 0.0, 0.16); }`;

const COMPOSITE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_scene;
uniform vec2 u_res;
uniform float u_time;
uniform float u_water; // waterline as uv.y from the bottom
out vec4 o;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

void main() {
  vec2 uv = v_uv;
  vec3 col;

  if (uv.y >= u_water) {
    // --- night sky ---
    float up = (uv.y - u_water) / (1.0 - u_water);
    col = mix(vec3(0.030, 0.045, 0.105), vec3(0.008, 0.010, 0.035), pow(up, 0.85));
    // faint horizon glow
    col += vec3(0.045, 0.028, 0.055) * exp(-up * 6.0);
    // twinkling stars
    vec2 cell = floor(uv * u_res / 2.0);
    float h = hash(cell);
    if (h > 0.9991) {
      float tw = 0.35 + 0.65 * (0.5 + 0.5 * sin(u_time * (1.5 + h * 300.0) + h * 90.0));
      col += vec3(0.85, 0.9, 1.0) * tw * smoothstep(0.0, 0.18, up) * 0.8;
    }
    col += texture(u_scene, uv).rgb;
  } else {
    // --- water ---
    float depth = (u_water - uv.y) / u_water;
    col = mix(vec3(0.012, 0.022, 0.05), vec3(0.004, 0.008, 0.022), depth);
    float ripple =
      sin(uv.y * 190.0 + u_time * 1.9) * 0.7 +
      sin(uv.y * 63.0 - u_time * 2.6) * 0.5 +
      sin((uv.x * 40.0 + uv.y * 110.0) + u_time * 1.2) * 0.35;
    // compressed mirror: the full sky show folds into the water band
    vec2 muv = vec2(
      uv.x + ripple * 0.004 * (0.35 + depth),
      u_water + (u_water - uv.y) * 3.1 + ripple * 0.004
    );
    if (muv.y <= 1.0) {
      vec3 refl = texture(u_scene, muv).rgb;
      col += refl * (0.55 - depth * 0.30) * vec3(0.72, 0.84, 1.0);
    }
    // waterline shimmer
    col += vec3(0.05, 0.07, 0.10) * exp(-(u_water - uv.y) * u_res.y * 0.35);
  }

  // gentle vignette
  vec2 c = uv - 0.5;
  col *= 1.0 - 0.38 * dot(c, c) * 1.6;
  o = vec4(col, 1.0);
}`;

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(s) ?? 'shader error');
    }
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(p) ?? 'link error');
  }
  return p;
}

export function createRenderer(
  canvas: HTMLCanvasElement,
  maxParticles: number,
  waterFrac: number,
): Renderer | null {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'high-performance',
  });
  if (!gl) return null;

  const pointProg = compile(gl, POINT_VS, POINT_FS);
  const fadeProg = compile(gl, QUAD_VS, FADE_FS);
  const compProg = compile(gl, QUAD_VS, COMPOSITE_FS);

  const uPointRes = gl.getUniformLocation(pointProg, 'u_res');
  const uCompRes = gl.getUniformLocation(compProg, 'u_res');
  const uTime = gl.getUniformLocation(compProg, 'u_time');
  const uWater = gl.getUniformLocation(compProg, 'u_water');
  const uScene = gl.getUniformLocation(compProg, 'u_scene');

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, maxParticles * 6 * 4, gl.STREAM_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  const quadVao = gl.createVertexArray(); // attributeless fullscreen triangle

  // persistence buffer
  let tex = gl.createTexture();
  const fbo = gl.createFramebuffer();
  let w = canvas.width;
  let h = canvas.height;

  function makeTarget() {
    gl!.bindTexture(gl!.TEXTURE_2D, tex);
    gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGBA8, w, h, 0, gl!.RGBA, gl!.UNSIGNED_BYTE, null);
    gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MIN_FILTER, gl!.LINEAR);
    gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MAG_FILTER, gl!.LINEAR);
    gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_S, gl!.CLAMP_TO_EDGE);
    gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_T, gl!.CLAMP_TO_EDGE);
    gl!.bindFramebuffer(gl!.FRAMEBUFFER, fbo);
    gl!.framebufferTexture2D(gl!.FRAMEBUFFER, gl!.COLOR_ATTACHMENT0, gl!.TEXTURE_2D, tex, 0);
    gl!.clearColor(0, 0, 0, 1);
    gl!.clear(gl!.COLOR_BUFFER_BIT);
    gl!.bindFramebuffer(gl!.FRAMEBUFFER, null);
  }
  makeTarget();

  return {
    resize(nw, nh) {
      w = nw;
      h = nh;
      makeTarget();
    },

    frame(view, count, time) {
      // 1) fade the persistence buffer a little (trails!)
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, w, h);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(fadeProg);
      gl.bindVertexArray(quadVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // 2) add the new particles
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(pointProg);
      gl.uniform2f(uPointRes, w, h);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, view.subarray(0, count * 6));
      gl.drawArrays(gl.POINTS, 0, count);

      // 3) composite to screen
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.BLEND);
      gl.useProgram(compProg);
      gl.uniform2f(uCompRes, w, h);
      gl.uniform1f(uTime, time);
      gl.uniform1f(uWater, 1.0 - waterFrac);
      gl.uniform1i(uScene, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.bindVertexArray(quadVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
  };
}

/** Minimal canvas2d fallback: no reflection, shorter trails, fewer shells. */
export function create2dRenderer(canvas: HTMLCanvasElement): Renderer {
  const ctx = canvas.getContext('2d')!;
  return {
    resize() {},
    frame(view, count) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = 'rgba(4, 6, 14, 0.22)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < count; i++) {
        const o = i * 6;
        const r = Math.min(255, view[o + 3] * 255);
        const g = Math.min(255, view[o + 4] * 255);
        const b = Math.min(255, view[o + 5] * 255);
        if (r + g + b < 8) continue;
        ctx.fillStyle = `rgb(${r | 0},${g | 0},${b | 0})`;
        const s = view[o + 2];
        ctx.fillRect(view[o] - s / 2, view[o + 1] - s / 2, s, s);
      }
    },
  };
}
