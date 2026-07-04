use crate::util::XorShift;
use wasm_bindgen::prelude::*;

const STAR_GRAVITY: f32 = 110.0; // px/s^2, scaled per-kind by grav mult
const ROCKET_GRAVITY: f32 = 220.0;
const TRAIL_EVERY: f32 = 1.0 / 90.0; // rocket trail spawn interval, seconds

// Burst kinds (the `kind` argument to launch())
pub const K_PEONY: u8 = 0;
pub const K_RING: u8 = 1;
pub const K_WILLOW: u8 = 2;
pub const K_PALM: u8 = 3;
pub const K_CROSSETTE: u8 = 4;
pub const K_STROBE: u8 = 5;
pub const K_SHAPE: u8 = 6;

const P_STAR: u8 = 0;
const P_ROCKET: u8 = 1;
const P_TRAIL: u8 = 2;
const P_SPLITTER: u8 = 3; // crossette star that breaks apart mid-flight
const P_FLASH: u8 = 4;

const PALETTES: [&[[f32; 3]]; 5] = [
    &[[1.0, 0.32, 0.34], [1.0, 0.45, 0.30], [1.0, 0.82, 0.40]], // reds + gold
    &[[0.29, 0.66, 1.0], [0.47, 0.78, 1.0], [0.85, 0.92, 1.0]], // blues + silver
    &[[1.0, 0.30, 0.32], [0.95, 0.96, 1.0], [0.29, 0.66, 1.0]], // red / white / blue
    &[[1.0, 0.82, 0.40], [1.0, 0.72, 0.30], [1.0, 0.90, 0.60]], // golds
    &[[0.95, 0.96, 1.0], [0.85, 0.92, 1.0], [1.0, 0.98, 0.90]], // silver strobe
];

#[derive(Clone, Copy)]
struct P {
    x: f32,
    y: f32,
    vx: f32,
    vy: f32,
    life: f32,
    max_life: f32,
    r: f32,
    g: f32,
    b: f32,
    size: f32,
    drag: f32,    // per-frame velocity retention at 60fps
    grav: f32,    // gravity multiplier
    flicker: f32, // 0 = steady, 1 = hard strobe
    freq: f32,    // flicker frequency, rad/s
    phase: f32,
    kind: u8,
    aux: f32, // rocket: unused; splitter: time until split
    // rocket burst payload
    burst_kind: u8,
    palette: u8,
    burst_size: f32,
    shape: u32,
}

impl Default for P {
    fn default() -> Self {
        P {
            x: 0.0,
            y: 0.0,
            vx: 0.0,
            vy: 0.0,
            life: 1.0,
            max_life: 1.0,
            r: 1.0,
            g: 1.0,
            b: 1.0,
            size: 2.5,
            drag: 0.92,
            grav: 0.5,
            flicker: 0.0,
            freq: 12.0,
            phase: 0.0,
            kind: P_STAR,
            aux: 0.0,
            burst_kind: K_PEONY,
            palette: 0,
            burst_size: 1.0,
            shape: 0,
        }
    }
}

/// The whole show: rockets, bursts, trails, shaped shells. JS drives the
/// schedule via launch() and reads back an interleaved render buffer of
/// [x, y, size, r, g, b] per live particle.
#[wasm_bindgen]
pub struct FireworksSim {
    parts: Vec<P>,
    spawn: Vec<P>,
    render: Vec<f32>,
    shapes: Vec<Vec<[f32; 2]>>,
    shape_colors: Vec<Vec<[f32; 3]>>, // empty = color from the shell's palette
    rng: XorShift,
    max: usize,
    width: f32,
    height: f32,
    water_frac: f32,
    trail_clock: f32,
}

#[wasm_bindgen]
impl FireworksSim {
    #[wasm_bindgen(constructor)]
    pub fn new(max_particles: u32, width: f32, height: f32, water_frac: f32, seed: u32) -> FireworksSim {
        let max = max_particles as usize;
        FireworksSim {
            parts: Vec::with_capacity(max),
            spawn: Vec::new(),
            render: vec![0.0; max * 6],
            shapes: Vec::new(),
            shape_colors: Vec::new(),
            rng: XorShift::new(seed),
            max,
            width,
            height,
            water_frac,
            trail_clock: 0.0,
        }
    }

    pub fn resize(&mut self, width: f32, height: f32) {
        self.width = width;
        self.height = height;
    }

    /// Register a burst shape: flat [x0, y0, x1, y1, ...] offsets in [-1, 1]
    /// (y down, matching canvas coords). Returns the shape id for launch().
    pub fn add_shape(&mut self, points: &[f32]) -> u32 {
        let pts = points.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        self.shapes.push(pts);
        self.shape_colors.push(Vec::new());
        (self.shapes.len() - 1) as u32
    }

    /// Like add_shape, but each point carries its own RGB (flat triples) —
    /// this is how the flag gets its stripes and canton.
    pub fn add_colored_shape(&mut self, points: &[f32], colors: &[f32]) -> u32 {
        let pts: Vec<[f32; 2]> = points.chunks_exact(2).map(|c| [c[0], c[1]]).collect();
        let mut cols: Vec<[f32; 3]> = colors.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
        cols.resize(pts.len(), [1.0, 1.0, 1.0]);
        self.shapes.push(pts);
        self.shape_colors.push(cols);
        (self.shapes.len() - 1) as u32
    }

    /// Fire a rocket that bursts near (target_x, target_y).
    pub fn launch(&mut self, target_x: f32, target_y: f32, kind: u8, palette: u8, size: f32, shape: u32) {
        let water_y = self.height * self.water_frac;
        let x0 = target_x + (self.rng.next_f32() - 0.5) * 60.0;
        let rise = (water_y - target_y).max(60.0);
        let vy0 = -(2.0 * ROCKET_GRAVITY * rise).sqrt() * (1.0 + self.rng.next_f32() * 0.04);
        let t_apex = -vy0 / ROCKET_GRAVITY;
        self.push(P {
            x: x0,
            y: water_y,
            vx: (target_x - x0) / t_apex,
            vy: vy0,
            life: t_apex + 1.0, // failsafe; bursts at apex
            max_life: t_apex + 1.0,
            r: 1.0,
            g: 0.9,
            b: 0.7,
            size: 2.6,
            drag: 1.0,
            grav: ROCKET_GRAVITY / STAR_GRAVITY,
            kind: P_ROCKET,
            burst_kind: kind,
            palette,
            burst_size: size,
            shape,
            ..P::default()
        });
    }

    pub fn step(&mut self, dt: f32) {
        let water_y = self.height * self.water_frac + 12.0;
        self.trail_clock += dt;
        let spawn_trails = self.trail_clock >= TRAIL_EVERY;
        if spawn_trails {
            self.trail_clock = 0.0;
        }

        let mut i = 0;
        while i < self.parts.len() {
            let mut p = self.parts[i];
            let damp = p.drag.powf(dt * 60.0);
            p.vx *= damp;
            p.vy = p.vy * damp + STAR_GRAVITY * p.grav * dt;
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.life -= dt;
            p.phase += p.freq * dt;

            let mut dead = p.life <= 0.0 || p.y > water_y;

            match p.kind {
                P_ROCKET => {
                    if spawn_trails && self.spawn.len() < 64 {
                        self.spawn.push(P {
                            x: p.x + (self.rng.next_f32() - 0.5) * 3.0,
                            y: p.y + (self.rng.next_f32() - 0.5) * 3.0,
                            vx: (self.rng.next_f32() - 0.5) * 30.0,
                            vy: (self.rng.next_f32() - 0.5) * 30.0 + 40.0,
                            life: 0.3 + self.rng.next_f32() * 0.2,
                            max_life: 0.5,
                            r: 1.0,
                            g: 0.75,
                            b: 0.42,
                            size: 1.7,
                            drag: 0.94,
                            grav: 0.2,
                            kind: P_TRAIL,
                            ..P::default()
                        });
                    }
                    // Burst just past the apex
                    if p.vy > -30.0 || p.life <= 0.05 {
                        self.explode(&p);
                        dead = true;
                    }
                }
                P_SPLITTER => {
                    if p.life <= p.aux {
                        let base = self.rng.next_f32() * std::f32::consts::TAU;
                        for k in 0..4 {
                            let a = base + k as f32 * std::f32::consts::FRAC_PI_2;
                            self.spawn.push(P {
                                x: p.x,
                                y: p.y,
                                vx: p.vx * 0.3 + a.cos() * 130.0,
                                vy: p.vy * 0.3 + a.sin() * 130.0,
                                life: 0.7 + self.rng.next_f32() * 0.4,
                                max_life: 1.1,
                                r: p.r,
                                g: p.g,
                                b: p.b,
                                size: 2.0,
                                drag: 0.93,
                                grav: 0.55,
                                flicker: 0.3,
                                freq: 25.0,
                                ..P::default()
                            });
                        }
                        dead = true;
                    }
                }
                _ => {}
            }

            if dead {
                self.parts.swap_remove(i);
            } else {
                self.parts[i] = p;
                i += 1;
            }
        }

        let room = self.max.saturating_sub(self.parts.len());
        for p in self.spawn.drain(..).take(room) {
            self.parts.push(p);
        }

        self.write_render();
    }

    pub fn count(&self) -> u32 {
        self.parts.len() as u32
    }

    pub fn data_ptr(&self) -> *const f32 {
        self.render.as_ptr()
    }
}

impl FireworksSim {
    fn push(&mut self, p: P) {
        if self.parts.len() < self.max {
            self.parts.push(p);
        }
    }

    fn pick(&mut self, palette: u8) -> [f32; 3] {
        let pal = PALETTES[(palette as usize).min(PALETTES.len() - 1)];
        pal[(self.rng.next() as usize) % pal.len()]
    }

    /// Approximately-normal sample via central limit
    fn gauss(&mut self) -> f32 {
        self.rng.next_f32() + self.rng.next_f32() + self.rng.next_f32() + self.rng.next_f32() - 2.0
    }

    /// Uniform direction on the unit sphere, projected to 2D by dropping z —
    /// this is what gives real shells their dense luminous rim.
    fn sphere_dir(&mut self) -> (f32, f32) {
        let (x, y, z) = (self.gauss(), self.gauss(), self.gauss());
        let len = (x * x + y * y + z * z).sqrt().max(1e-4);
        (x / len, y / len)
    }

    fn explode(&mut self, shell: &P) {
        let s = shell.burst_size;
        // The initial flash
        self.spawn.push(P {
            x: shell.x,
            y: shell.y,
            life: 0.13,
            max_life: 0.13,
            size: 15.0 * s,
            drag: 1.0,
            grav: 0.0,
            kind: P_FLASH,
            ..P::default()
        });

        match shell.burst_kind {
            K_RING => {
                // A circle in a randomly tilted plane, projected — an ellipse
                let (nx, ny) = self.sphere_dir();
                let nz = (1.0 - (nx * nx + ny * ny)).max(0.0).sqrt();
                // basis vectors perpendicular to n (only x,y needed after projection)
                let (ux, uy) = {
                    let l = (nx * nx + ny * ny).sqrt();
                    if l < 0.05 {
                        (1.0, 0.0)
                    } else {
                        (-ny / l, nx / l)
                    }
                };
                let (vx2, vy2) = (uy * nz, -ux * nz);
                let col = self.pick(shell.palette);
                let n = (90.0 * s) as usize;
                for k in 0..n {
                    let a = k as f32 / n as f32 * std::f32::consts::TAU;
                    let sp = 760.0 * s * (1.0 + (self.rng.next_f32() - 0.5) * 0.05);
                    self.spawn.push(P {
                        x: shell.x,
                        y: shell.y,
                        vx: (ux * a.cos() + vx2 * a.sin()) * sp,
                        vy: (uy * a.cos() + vy2 * a.sin()) * sp,
                        life: 1.5 + self.rng.next_f32() * 0.6,
                        max_life: 2.1,
                        r: col[0],
                        g: col[1],
                        b: col[2],
                        size: 2.6,
                        drag: 0.915,
                        grav: 0.5,
                        flicker: 0.25,
                        freq: 18.0,
                        phase: self.rng.next_f32() * 6.28,
                        ..P::default()
                    });
                }
            }
            K_WILLOW => {
                let n = (260.0 * s) as usize;
                for _ in 0..n {
                    let (dx, dy) = self.sphere_dir();
                    let sp = 230.0 * s * (0.85 + self.rng.next_f32() * 0.3);
                    self.spawn.push(P {
                        x: shell.x,
                        y: shell.y,
                        vx: dx * sp,
                        vy: dy * sp,
                        life: 2.9 + self.rng.next_f32() * 1.3,
                        max_life: 4.2,
                        r: 1.0,
                        g: 0.76,
                        b: 0.38,
                        size: 2.0,
                        drag: 0.975,
                        grav: 0.32,
                        flicker: 0.35,
                        freq: 10.0,
                        phase: self.rng.next_f32() * 6.28,
                        ..P::default()
                    });
                }
            }
            K_PALM => {
                let arms = 9 + (self.rng.next() % 4) as usize;
                let base = self.rng.next_f32() * std::f32::consts::TAU;
                let col = self.pick(shell.palette);
                for a in 0..arms {
                    let ang = base + a as f32 / arms as f32 * std::f32::consts::TAU;
                    for j in 0..14 {
                        let sp = 520.0 * s * (0.55 + j as f32 / 14.0 * 0.45);
                        let wob = (self.rng.next_f32() - 0.5) * 0.09;
                        self.spawn.push(P {
                            x: shell.x,
                            y: shell.y,
                            vx: (ang + wob).cos() * sp,
                            vy: (ang + wob).sin() * sp - 60.0,
                            life: 1.7 + self.rng.next_f32() * 0.7,
                            max_life: 2.4,
                            r: col[0],
                            g: col[1],
                            b: col[2],
                            size: 3.4,
                            drag: 0.94,
                            grav: 0.55,
                            flicker: 0.2,
                            freq: 14.0,
                            phase: self.rng.next_f32() * 6.28,
                            ..P::default()
                        });
                    }
                }
            }
            K_CROSSETTE => {
                let col = self.pick(shell.palette);
                let n = (26.0 * s) as usize;
                for _ in 0..n {
                    let (dx, dy) = self.sphere_dir();
                    let sp = 620.0 * s * (0.9 + self.rng.next_f32() * 0.2);
                    let life = 1.5 + self.rng.next_f32() * 0.4;
                    self.spawn.push(P {
                        x: shell.x,
                        y: shell.y,
                        vx: dx * sp,
                        vy: dy * sp,
                        life,
                        max_life: life,
                        aux: life - (0.5 + self.rng.next_f32() * 0.3), // split time
                        r: col[0],
                        g: col[1],
                        b: col[2],
                        size: 2.8,
                        drag: 0.93,
                        grav: 0.5,
                        kind: P_SPLITTER,
                        ..P::default()
                    });
                }
            }
            K_STROBE => {
                let n = (340.0 * s) as usize;
                for _ in 0..n {
                    let (dx, dy) = self.sphere_dir();
                    let sp = 820.0 * s * (0.55 + self.rng.next_f32() * 0.5);
                    self.spawn.push(P {
                        x: shell.x,
                        y: shell.y,
                        vx: dx * sp,
                        vy: dy * sp,
                        life: 1.9 + self.rng.next_f32() * 0.9,
                        max_life: 2.8,
                        r: 0.95,
                        g: 0.96,
                        b: 1.0,
                        size: 2.3,
                        drag: 0.90,
                        grav: 0.42,
                        flicker: 1.0,
                        freq: 34.0 + self.rng.next_f32() * 14.0,
                        phase: self.rng.next_f32() * 6.28,
                        ..P::default()
                    });
                }
            }
            K_SHAPE => {
                let idx = (shell.shape as usize).min(self.shapes.len().saturating_sub(1));
                if self.shapes.is_empty() {
                    return;
                }
                let col = self.pick(shell.palette);
                let (sx, sy) = (shell.x, shell.y);
                // Stars are flung at velocities proportional to their target
                // offset; heavy drag decelerates them INTO the pattern
                for pi in 0..self.shapes[idx].len() {
                    let [ox, oy] = self.shapes[idx][pi];
                    let c = if self.shape_colors[idx].is_empty() {
                        col
                    } else {
                        self.shape_colors[idx][pi]
                    };
                    let jx = (self.rng.next_f32() - 0.5) * 16.0;
                    let jy = (self.rng.next_f32() - 0.5) * 16.0;
                    self.spawn.push(P {
                        x: sx,
                        y: sy,
                        vx: ox * 880.0 * s + jx,
                        vy: oy * 880.0 * s + jy,
                        life: 2.1 + self.rng.next_f32() * 0.5,
                        max_life: 2.6,
                        r: c[0],
                        g: c[1],
                        b: c[2],
                        size: 2.6,
                        drag: 0.90,
                        grav: 0.30,
                        flicker: 0.25,
                        freq: 16.0,
                        phase: self.rng.next_f32() * 6.28,
                        ..P::default()
                    });
                }
            }
            // K_PEONY and anything unknown
            _ => {
                let col = self.pick(shell.palette);
                let two_tone = self.rng.next_f32() < 0.4;
                let col2 = self.pick(shell.palette);
                let n = (380.0 * s) as usize;
                for k in 0..n {
                    let (dx, dy) = self.sphere_dir();
                    let sp = 880.0 * s * (0.92 + self.rng.next_f32() * 0.16);
                    let c = if two_tone && k % 2 == 0 { col2 } else { col };
                    self.spawn.push(P {
                        x: shell.x,
                        y: shell.y,
                        vx: dx * sp,
                        vy: dy * sp,
                        life: 1.3 + self.rng.next_f32() * 0.7,
                        max_life: 2.0,
                        r: c[0],
                        g: c[1],
                        b: c[2],
                        size: 2.5,
                        drag: 0.915,
                        grav: 0.5,
                        flicker: 0.22,
                        freq: 17.0,
                        phase: self.rng.next_f32() * 6.28,
                        ..P::default()
                    });
                }
            }
        }
    }

    fn write_render(&mut self) {
        for (i, p) in self.parts.iter().enumerate() {
            let t = (p.life / p.max_life).clamp(0.0, 1.0);
            // white-hot at birth -> base color -> fading ember
            let hot = ((t - 0.75) * 4.0).clamp(0.0, 1.0);
            let fade = (t * 4.0).clamp(0.0, 1.0); // last 25% of life fades out
            let mut bright = fade * (1.0 - p.flicker * 0.5 * (1.0 + (p.phase).sin()));
            if p.flicker > 0.8 {
                // hard strobe: on/off rather than shimmer
                bright = fade * if p.phase.sin() > -0.2 { 1.0 } else { 0.05 };
            }
            let o = i * 6;
            self.render[o] = p.x;
            self.render[o + 1] = p.y;
            self.render[o + 2] = p.size * (0.6 + 0.4 * t);
            self.render[o + 3] = (p.r + (1.0 - p.r) * hot) * bright;
            self.render[o + 4] = (p.g + (1.0 - p.g) * hot) * bright;
            self.render[o + 5] = (p.b + (1.0 - p.b) * hot) * bright;
        }
    }
}
