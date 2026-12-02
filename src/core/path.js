// Path subset: single-contour paths with M, L, C, Q, Z (absolute or
// relative). All animated path keyframes must share the same command
// signature (same commands and arity) so interpolation is well defined.

const COMMAND_ARITY = { M: 2, L: 2, C: 6, Q: 4, Z: 0 };
const TOKEN_RE = /[MLCQZmlcqz]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi;

export class PathError extends Error {}

export function parsePathD(d) {
  if (typeof d !== 'string' || !d.trim()) throw new PathError('empty path data');
  const tokens = d.match(TOKEN_RE);
  if (!tokens) throw new PathError(`invalid path data: ${d.slice(0, 40)}`);
  const commands = [];
  let i = 0;
  let cursor = { x: 0, y: 0 };
  let start = { x: 0, y: 0 };
  let hasSubpath = false;
  while (i < tokens.length) {
    const token = tokens[i];
    if (!/[a-z]/i.test(token)) throw new PathError(`expected command at "${token}" in ${d.slice(0, 60)}`);
    const cmd = token.toUpperCase();
    const relative = token !== cmd;
    if (!(cmd in COMMAND_ARITY)) throw new PathError(`unsupported path command "${token}"`);
    const arity = COMMAND_ARITY[cmd];
    const args = [];
    for (let k = 0; k < arity; k += 1) {
      const num = Number(tokens[i + 1 + k]);
      if (!Number.isFinite(num)) throw new PathError(`bad number for ${cmd} in ${d.slice(0, 60)}`);
      args.push(num);
    }
    i += 1 + arity;
    if (cmd === 'Z') {
      commands.push({ cmd: 'Z', args: [] });
      cursor = { ...start };
      continue;
    }
    // Normalize to absolute coordinates.
    const abs = args.slice();
    if (relative) {
      for (let k = 0; k < abs.length; k += 2) {
        abs[k] += cursor.x;
        abs[k + 1] += cursor.y;
      }
    }
    if (cmd === 'M') {
      // M may be followed by implicit L pairs; our subset uses one M.
      if (hasSubpath) throw new PathError('multiple subpaths (M) are not supported in the exchange subset');
      hasSubpath = true;
      start = { x: abs[0], y: abs[1] };
      cursor = { ...start };
      commands.push({ cmd: 'M', args: abs });
    } else if (cmd === 'L') {
      cursor = { x: abs[0], y: abs[1] };
      commands.push({ cmd: 'L', args: abs });
    } else if (cmd === 'C') {
      cursor = { x: abs[4], y: abs[5] };
      commands.push({ cmd: 'C', args: abs });
    } else if (cmd === 'Q') {
      cursor = { x: abs[2], y: abs[3] };
      commands.push({ cmd: 'Q', args: abs });
    }
  }
  if (!hasSubpath) throw new PathError('path has no M command');
  const closed = commands[commands.length - 1].cmd === 'Z';
  return { commands, closed, d };
}

export function pathSignature(parsed) {
  return parsed.commands.map((c) => c.cmd + c.args.length).join('|');
}

export function serializeCommands(commands) {
  return commands
    .map((c) => `${c.cmd}${c.args.map((n) => roundNum(n)).join(' ')}`)
    .join(' ');
}

function roundNum(n) {
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
}

// Interpolate two morph-compatible path strings at u in [0,1].
export function interpolatePathD(d0, d1, u) {
  const p0 = parsePathD(d0);
  const p1 = parsePathD(d1);
  const sig0 = pathSignature(p0);
  const sig1 = pathSignature(p1);
  if (sig0 !== sig1) {
    throw new PathError(`path morph signature mismatch: ${sig0} != ${sig1}`);
  }
  const out = p0.commands.map((c0, ci) => {
    const c1 = p1.commands[ci];
    const args = c0.args.map((v, k) => v + (c1.args[k] - v) * u);
    return { cmd: c0.cmd, args };
  });
  return serializeCommands(out);
}

// All coordinate-ish points of a path (endpoints + controls), for bounds.
export function pathPoints(d) {
  const parsed = parsePathD(d);
  const pts = [];
  for (const c of parsed.commands) {
    for (let k = 0; k < c.args.length; k += 2) pts.push({ x: c.args[k], y: c.args[k + 1] });
  }
  return pts;
}

function quadToCubicArgs(qx, qy, ex, ey, sx, sy) {
  return [
    sx + (2 / 3) * (qx - sx),
    sy + (2 / 3) * (qy - sy),
    ex + (2 / 3) * (qx - ex),
    ey + (2 / 3) * (qy - ey),
    ex,
    ey,
  ];
}

const EPS = 1e-6;

const handleNum = (n) => {
  const r = Math.round(n * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
};

// Convert a path d into Lottie shape-path data:
//   { c: closed, v: [[x,y]...], i: [in-handle...], o: [out-handle...] }
// Lottie's shape JSON stores vertices in layer-local absolute coordinates
// but the i/o tangent handles as RELATIVE offsets from their vertex. The
// pinned player (5.12.2) adds v[i] to i[i]/o[i] at load
// (DataManager.convertPathsToAbsoluteValues), after which its SVG path
// builder emits C o[i-1] i[i] v[i]. Emitting absolute control points here
// would be added to the vertex a second time and blow the path outward.
export function pathToLottieShape(d) {
  const parsed = parsePathD(d);
  const cmds = parsed.commands;
  const mIdx = cmds.findIndex((c) => c.cmd === 'M');
  const startCmd = cmds[mIdx];
  const start = { x: startCmd.args[0], y: startCmd.args[1] };

  const vertices = [{ v: [start.x, start.y], i: [0, 0], o: [0, 0] }];
  let current = start;
  const closed = parsed.closed;

  // Commands after M, dropping a trailing Z.
  const drawCmds = cmds.slice(mIdx + 1).filter((c) => c.cmd !== 'Z');

  for (let ci = 0; ci < drawCmds.length; ci += 1) {
    const c = drawCmds[ci];
    let c1;
    let c2;
    let end;
    if (c.cmd === 'L') {
      end = { x: c.args[0], y: c.args[1] };
      c1 = { ...current };
      c2 = { ...end };
    } else if (c.cmd === 'C') {
      c1 = { x: c.args[0], y: c.args[1] };
      c2 = { x: c.args[2], y: c.args[3] };
      end = { x: c.args[4], y: c.args[5] };
    } else if (c.cmd === 'Q') {
      end = { x: c.args[2], y: c.args[3] };
      const cubic = quadToCubicArgs(c.args[0], c.args[1], end.x, end.y, current.x, current.y);
      c1 = { x: cubic[0], y: cubic[1] };
      c2 = { x: cubic[2], y: cubic[3] };
    } else {
      throw new PathError(`unsupported command ${c.cmd}`);
    }

    const returnsToStart = Math.abs(end.x - start.x) <= EPS && Math.abs(end.y - start.y) <= EPS;
    const isClosingSegment = closed && ci === drawCmds.length - 1 && returnsToStart;
    const lastVertex = vertices[vertices.length - 1].v;

    if (isClosingSegment) {
      // Closing cubic: outgoing handle of the last vertex is c1 relative to
      // that vertex; incoming handle of the start vertex is c2 relative to
      // start (the segment ends at start, so no new vertex is pushed).
      vertices[vertices.length - 1].o = [
        handleNum(c1.x - lastVertex[0]),
        handleNum(c1.y - lastVertex[1]),
      ];
      vertices[0].i = [handleNum(c2.x - start.x), handleNum(c2.y - start.y)];
    } else {
      vertices[vertices.length - 1].o = [
        handleNum(c1.x - lastVertex[0]),
        handleNum(c1.y - lastVertex[1]),
      ];
      vertices.push({
        v: [end.x, end.y],
        i: [handleNum(c2.x - end.x), handleNum(c2.y - end.y)],
        o: [0, 0],
      });
      current = end;
    }
  }

  // If Z closed a path whose last draw segment did not return to start,
  // Lottie draws the implicit closure as a straight line; the zero handles
  // left on the last vertex o and start i produce exactly that.
  return {
    c: closed,
    v: vertices.map((q) => q.v),
    i: vertices.map((q) => q.i),
    o: vertices.map((q) => q.o),
  };
}

export function parseColor(input) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(String(input).trim());
  if (!m) throw new PathError(`color must be #rrggbb sRGB, got ${input}`);
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function colorToUnit(input) {
  const c = parseColor(input);
  return [c.r / 255, c.g / 255, c.b / 255];
}

export function rgbaString(color, alpha = 1) {
  const c = parseColor(color);
  return `rgba(${c.r},${c.g},${c.b},${alpha})`;
}
