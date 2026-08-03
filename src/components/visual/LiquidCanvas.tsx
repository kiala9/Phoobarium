import { useEffect, useRef } from "react";

const vertexSource = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position, 0.0, 1.0); }`;

const fragmentSource = `#version 300 es
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform vec2 u_pointer;
out vec4 outColor;

float blob(vec2 uv, vec2 center, float radius) {
  return radius / max(length(uv - center), .001);
}

void main() {
  vec2 uv = (gl_FragCoord.xy * 2.0 - u_resolution.xy) / min(u_resolution.x, u_resolution.y);
  float t = u_time * .18;
  vec2 pointer = (u_pointer * 2.0 - 1.0) * vec2(u_resolution.x / u_resolution.y, 1.0);
  float field = 0.0;
  field += blob(uv, vec2(sin(t) * .42, cos(t * 1.1) * .26), .48);
  field += blob(uv, vec2(cos(t * .8 + 1.2) * .62, sin(t * 1.3) * .36), .36);
  field += blob(uv, vec2(sin(t * 1.4 + 2.4) * .48, cos(t * .7) * .52), .31);
  field += blob(uv, pointer * .16, .14);
  float edge = smoothstep(1.0, 2.5, field);
  vec3 indigo = vec3(.15, .10, .44);
  vec3 blue = vec3(.18, .52, .98);
  vec3 pink = vec3(.92, .27, .62);
  vec3 color = mix(indigo, blue, smoothstep(-.4, .75, uv.x + sin(t) * .12));
  color = mix(color, pink, smoothstep(.05, .85, field - uv.y * .22));
  float glow = pow(max(field - 1.4, 0.0), .7) * .13;
  color += glow + vec3(.25, .34, .7) * pow(edge, 4.0) * .18;
  color *= .78 + .22 * smoothstep(1.0, 2.0, field);
  outColor = vec4(color, 1.0);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function LiquidCanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const gl = canvas?.getContext("webgl2", { alpha: false, antialias: false });
    if (!canvas || !gl) return;

    const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource);
    const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
    const program = gl.createProgram();
    if (!vertex || !fragment || !program) return;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, "a_position");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const resolution = gl.getUniformLocation(program, "u_resolution");
    const time = gl.getUniformLocation(program, "u_time");
    const pointer = gl.getUniformLocation(program, "u_pointer");
    const pointerPosition = { x: 0.5, y: 0.5 };
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;

    const onPointerMove = (event: PointerEvent) => {
      const bounds = canvas.getBoundingClientRect();
      pointerPosition.x = (event.clientX - bounds.left) / bounds.width;
      pointerPosition.y = 1 - (event.clientY - bounds.top) / bounds.height;
    };

    // A covered or unfocused window has no visible animation to serve; only
    // keep the WebGL loop alive while the canvas can actually be seen. The
    // spectrum (RealtimeSpectrum) and the playback tick already follow the
    // same rule.
    const shouldAnimate = () =>
      !reduceMotion && document.visibilityState === "visible" && document.hasFocus();

    const render = (now: number) => {
      frame = 0;
      const width = Math.max(1, Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 1.5)));
      const height = Math.max(1, Math.round(canvas.clientHeight * Math.min(devicePixelRatio, 1.5)));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.viewport(0, 0, width, height);
      gl.useProgram(program);
      gl.uniform2f(resolution, width, height);
      gl.uniform1f(time, reduceMotion ? 0 : now / 1000);
      gl.uniform2f(pointer, pointerPosition.x, pointerPosition.y);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (shouldAnimate()) frame = requestAnimationFrame(render);
    };

    const syncAnimation = () => {
      if (shouldAnimate()) {
        if (frame === 0) frame = requestAnimationFrame(render);
        return;
      }
      if (frame !== 0) cancelAnimationFrame(frame);
      frame = 0;
    };

    canvas.addEventListener("pointermove", onPointerMove);
    window.addEventListener("focus", syncAnimation);
    window.addEventListener("blur", syncAnimation);
    document.addEventListener("visibilitychange", syncAnimation);
    render(0);
    syncAnimation();
    return () => {
      canvas.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("focus", syncAnimation);
      window.removeEventListener("blur", syncAnimation);
      document.removeEventListener("visibilitychange", syncAnimation);
      cancelAnimationFrame(frame);
      gl.deleteProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      gl.deleteBuffer(buffer);
    };
  }, []);

  return <canvas aria-hidden="true" className="liquid-canvas" ref={canvasRef} />;
}
