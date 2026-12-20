//! 3D 双环同心圆知识图谱力导向布局引擎（移植自 windows/apps/web/src/lib/graph3dLayout.ts）
//!
//! 结构：
//! - 核心环（Core）：被 >= 2 篇论文共享的实体，越靠圆心表示共识度越高；
//! - 外围环（Outer）：仅出现在单篇论文中的实体；
//! - 论文壳（Paper）：论文节点分布在外圈球壳上，通过成员弹簧连接自身实体。

use glam::{Mat4, Vec3, Vec4};
use readx_core::models::KnowledgeGraphData;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloudRing {
    Core,
    Outer,
    Paper,
}

#[derive(Debug, Clone)]
pub struct CloudNode {
    pub id: String,
    pub label: String,
    pub kind: String, // "concept" | "method" | "conclusion" | "paper"
    pub ring: CloudRing,
    pub docs: Vec<String>,
    pub evidence: Vec<String>,
    pub share: usize,
    pub degree: usize,
    pub size: f32,
    pub pos: Vec3,
    pub target_radius: f32,
}

#[derive(Debug, Clone)]
pub struct CloudLink {
    pub id: String,
    pub from: usize,
    pub to: usize,
    pub is_relation: bool,
    pub label: String,
}

#[derive(Debug, Clone)]
pub struct CloudLayout {
    pub nodes: Vec<CloudNode>,
    pub links: Vec<CloudLink>,
    pub radius: f32,
    pub core_count: usize,
    pub outer_count: usize,
    pub paper_count: usize,
    pub iterations: usize,
    pub converged: bool,
}

/// FNV-1a 确定性哈希（保证同一图谱每次收敛到完全相同的 3D 点云）
fn hash_str(s: &str) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for b in s.as_bytes() {
        h ^= *b as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

fn seeded_unit(seed: u32, salt: u32) -> f32 {
    let mut v = seed ^ salt.wrapping_add(1).wrapping_mul(0x9e37_79b9);
    v = (v ^ (v >> 15)).wrapping_mul(0x85eb_ca6b);
    v = (v ^ (v >> 13)).wrapping_mul(0xc2b2_ae35);
    let out = v ^ (v >> 16);
    (out as f64 / 4_294_967_296.0) as f32
}

fn fibonacci_sphere_point(idx: usize, total: usize, seed: u32, radius: f32) -> Vec3 {
    let n = total.max(1) as f32;
    let golden_angle = std::f32::consts::PI * (3.0 - 5.0_f32.sqrt());
    // 黄金螺旋均匀覆盖南北半球，避免小图谱随机聚拢在单侧
    let base_y = 1.0 - (2.0 * (idx as f32 + 0.5)) / n;
    let jitter_y = (seeded_unit(seed, 1) - 0.5) * (0.28 / n.sqrt());
    let u = (base_y + jitter_y).clamp(-0.92, 0.92);
    let theta = idx as f32 * golden_angle + seeded_unit(seed, 2) * 0.35;
    let r_xy = (1.0 - u * u).max(0.0).sqrt();
    Vec3::new(r_xy * theta.cos(), u, r_xy * theta.sin()) * radius
}

impl CloudLayout {
    pub fn build(data: &KnowledgeGraphData) -> Self {
        let base_radius = 100.0_f32;
        let mut nodes = Vec::new();
        let mut index_by_id: HashMap<String, usize> = HashMap::new();

        let max_share = data
            .nodes
            .iter()
            .map(|n| n.docs.len())
            .max()
            .unwrap_or(1)
            .max(2) as f32;

        let mut core_total = 0usize;
        let mut outer_total = 0usize;
        for n in &data.nodes {
            if n.docs.len() >= 2 {
                core_total += 1;
            } else {
                outer_total += 1;
            }
        }

        let mut core_count = 0;
        let mut outer_count = 0;

        for n in &data.nodes {
            let share = n.docs.len();
            let seed = hash_str(&n.id);
            let (ring, target_radius, pos) = if share >= 2 {
                let ring_idx = core_count;
                core_count += 1;
                let t = 1.0 - ((share as f32 - 2.0) / (max_share - 1.0)).clamp(0.0, 1.0);
                let r = base_radius * (0.22 + 0.24 * t);
                (CloudRing::Core, r, fibonacci_sphere_point(ring_idx, core_total, seed, r))
            } else {
                let ring_idx = outer_count;
                outer_count += 1;
                let r = base_radius * 0.68;
                (CloudRing::Outer, r, fibonacci_sphere_point(ring_idx, outer_total, seed, r))
            };
            let idx = nodes.len();
            index_by_id.insert(n.id.clone(), idx);
            nodes.push(CloudNode {
                id: n.id.clone(),
                label: n.label.clone(),
                kind: n.kind.clone(),
                ring,
                docs: n.docs.clone(),
                evidence: n.evidence.clone(),
                share,
                degree: 0,
                size: (1.0 + (share as f32).sqrt() * 0.65).min(3.0),
                pos,
                target_radius,
            });
        }

        let paper_count = data.papers.len();
        let mut paper_index: HashMap<String, usize> = HashMap::new();
        for (paper_idx, p) in data.papers.iter().enumerate() {
            let pid = format!("paper:{}", p.key);
            let seed = hash_str(&pid);
            let target_radius = base_radius * 1.02;
            let pos = fibonacci_sphere_point(paper_idx, paper_count, seed, target_radius);
            let idx = nodes.len();
            paper_index.insert(p.key.clone(), idx);
            index_by_id.insert(pid.clone(), idx);
            nodes.push(CloudNode {
                id: pid,
                label: p.title.clone(),
                kind: "paper".into(),
                ring: CloudRing::Paper,
                docs: vec![p.key.clone()],
                evidence: Vec::new(),
                share: 1,
                degree: 0,
                size: 1.8,
                pos,
                target_radius,
            });
        }

        let mut links = Vec::new();
        for e in &data.edges {
            if let (Some(&a), Some(&b)) = (index_by_id.get(&e.from), index_by_id.get(&e.to)) {
                nodes[a].degree += 1;
                nodes[b].degree += 1;
                links.push(CloudLink {
                    id: e.id.clone(),
                    from: a,
                    to: b,
                    is_relation: true,
                    label: e.label.clone(),
                });
            }
        }

        for i in 0..(nodes.len() - paper_count) {
            let docs = nodes[i].docs.clone();
            for key in docs {
                if let Some(&p_idx) = paper_index.get(&key) {
                    nodes[i].degree += 1;
                    nodes[p_idx].degree += 1;
                    links.push(CloudLink {
                        id: format!("mem-{}-{}", p_idx, i),
                        from: p_idx,
                        to: i,
                        is_relation: false,
                        label: "contains".into(),
                    });
                }
            }
        }

        let mut layout = Self {
            nodes,
            links,
            radius: base_radius,
            core_count,
            outer_count,
            paper_count,
            iterations: 0,
            converged: false,
        };
        layout.settle(120);
        layout
    }

    /// 执行确定性力导向收敛
    pub fn settle(&mut self, max_iters: usize) {
        let count = self.nodes.len();
        if count == 0 {
            self.converged = true;
            return;
        }
        let mut vel = vec![Vec3::ZERO; count];
        let threshold = self.radius * 0.004;
        let sample_stride = (count / 300).max(1);

        for _ in 0..max_iters {
            let mut forces = vec![Vec3::ZERO; count];
            let repulsion = self.radius * self.radius * 0.06 * sample_stride as f32;
            let cutoff_sq = (self.radius * 1.2).powi(2);

            // 1. 实体斥力
            for i in 0..count {
                if self.nodes[i].ring == CloudRing::Paper {
                    continue;
                }
                let mut j = i + 1;
                while j < count {
                    if self.nodes[j].ring != CloudRing::Paper {
                        let d = self.nodes[i].pos - self.nodes[j].pos;
                        let dist_sq = d.length_squared();
                        if dist_sq > 1e-6 && dist_sq < cutoff_sq {
                            let f = d * (repulsion / (dist_sq * dist_sq.sqrt()));
                            forces[i] += f;
                            forces[j] -= f;
                        }
                    }
                    j += sample_stride;
                }
            }

            // 2. 关系弹簧与成员弹簧
            for link in &self.links {
                let a = &self.nodes[link.from];
                let b = &self.nodes[link.to];
                let d = b.pos - a.pos;
                let dist = d.length().max(1e-4);
                let (rest, strength) = if link.is_relation {
                    (self.radius * 0.32, 0.045_f32)
                } else {
                    let entity_r = if a.ring == CloudRing::Paper {
                        b.target_radius
                    } else {
                        a.target_radius
                    };
                    ((self.radius * 1.02 - entity_r).max(12.0), 0.032_f32)
                };
                let f = (d / dist) * ((dist - rest) * strength);
                forces[link.from] += f;
                forces[link.to] -= f;
            }

            // 3. 球壳径向约束
            for i in 0..count {
                let pos = self.nodes[i].pos;
                let dist = pos.length().max(1e-4);
                let target = self.nodes[i].target_radius;
                let radial = (pos / dist) * ((target - dist) * 0.14);
                forces[i] += radial;
            }

            // 4. 积分与阻尼
            let mut max_move = 0.0_f32;
            for i in 0..count {
                vel[i] = (vel[i] + forces[i] * 0.18) * 0.78;
                let step_len = vel[i].length();
                if step_len > self.radius * 0.12 {
                    vel[i] = vel[i] * (self.radius * 0.12 / step_len);
                }
                self.nodes[i].pos += vel[i];
                max_move = max_move.max(vel[i].length());
            }

            self.iterations += 1;
            if max_move < threshold {
                self.converged = true;
                break;
            }
        }

        // 将点云质心重新居中到原点，确保在任何节点数下都对称落于同心圆内
        let centroid = self.nodes.iter().fold(Vec3::ZERO, |acc, n| acc + n.pos) / (count as f32);
        for n in &mut self.nodes {
            n.pos -= centroid;
        }
    }
}

/// 3D 轨道相机（用于 wgpu 原生渲染管线）
#[derive(Debug, Clone, Copy)]
pub struct OrbitCamera {
    pub yaw: f32,
    pub pitch: f32,
    pub distance: f32,
    pub target: Vec3,
    pub fov_y: f32,
}

impl Default for OrbitCamera {
    fn default() -> Self {
        Self {
            yaw: 1.05,
            pitch: 0.18,
            distance: 320.0,
            target: Vec3::ZERO,
            fov_y: 45.0_f32.to_radians(),
        }
    }
}

impl OrbitCamera {
    pub fn eye(&self) -> Vec3 {
        let cp = self.pitch.cos();
        let dir = Vec3::new(cp * self.yaw.sin(), self.pitch.sin(), cp * self.yaw.cos());
        self.target + dir * self.distance
    }

    pub fn view_matrix(&self) -> Mat4 {
        Mat4::look_at_rh(self.eye(), self.target, Vec3::Y)
    }

    pub fn proj_matrix(&self, aspect: f32) -> Mat4 {
        Mat4::perspective_rh(self.fov_y, aspect.max(0.1), 1.0, 2000.0)
    }

    pub fn view_proj(&self, aspect: f32) -> Mat4 {
        self.proj_matrix(aspect) * self.view_matrix()
    }

    /// 投影 3D 坐标到归一化屏幕坐标 [0..1, 0..1]，返回 (nx, ny, clip_z)
    pub fn project_to_screen(&self, pos: Vec3, aspect: f32) -> Option<(f32, f32, f32)> {
        let clip = self.view_proj(aspect) * Vec4::new(pos.x, pos.y, pos.z, 1.0);
        if clip.w <= 1e-4 {
            return None;
        }
        let ndc = clip.truncate() / clip.w;
        if ndc.z < 0.0 || ndc.z > 1.0 {
            return None;
        }
        let sx = (ndc.x + 1.0) * 0.5;
        let sy = (1.0 - ndc.y) * 0.5;
        Some((sx, sy, ndc.z))
    }

    /// 相机平移（屏幕空间右/上方向）
    pub fn pan(&mut self, dx_norm: f32, dy_norm: f32) {
        let forward = (self.target - self.eye()).normalize_or_zero();
        let right = forward.cross(Vec3::Y).normalize_or_zero();
        let up = right.cross(forward).normalize_or_zero();
        let scale = self.distance * 0.8;
        self.target += (-right * dx_norm + up * dy_norm) * scale;
    }

    /// 按屏幕点击位置拾取最近的 3D 节点
    pub fn pick_node(
        &self,
        nodes: &[CloudNode],
        norm_x: f32,
        norm_y: f32,
        aspect: f32,
        max_radius_norm: f32,
    ) -> Option<usize> {
        let mut best: Option<(usize, f32)> = None;
        for (idx, node) in nodes.iter().enumerate() {
            if let Some((sx, sy, _z)) = self.project_to_screen(node.pos, aspect) {
                let dx = (sx - norm_x) * aspect;
                let dy = sy - norm_y;
                let dist = (dx * dx + dy * dy).sqrt();
                if dist <= max_radius_norm {
                    if best.map(|(_, d)| dist < d).unwrap_or(true) {
                        best = Some((idx, dist));
                    }
                }
            }
        }
        best.map(|(i, _)| i)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use readx_core::models::{GraphEdge, GraphNode, GraphPaper};

    fn sample_graph() -> KnowledgeGraphData {
        KnowledgeGraphData {
            papers: vec![
                GraphPaper { key: "p1".into(), title: "Paper 1".into() },
                GraphPaper { key: "p2".into(), title: "Paper 2".into() },
            ],
            nodes: vec![
                GraphNode { id: "shared".into(), label: "CBCT".into(), kind: "concept".into(), docs: vec!["p1".into(), "p2".into()], evidence: vec![] },
                GraphNode { id: "solo".into(), label: "Hash".into(), kind: "method".into(), docs: vec!["p1".into()], evidence: vec![] },
            ],
            edges: vec![
                GraphEdge { id: "e1".into(), from: "solo".into(), to: "shared".into(), label: "uses".into(), docs: vec!["p1".into()] },
            ],
        }
    }

    #[test]
    fn layout_is_deterministic_and_assigns_rings() {
        let g = sample_graph();
        let a = CloudLayout::build(&g);
        let b = CloudLayout::build(&g);
        assert_eq!(a.core_count, 1);
        assert_eq!(a.outer_count, 1);
        assert_eq!(a.paper_count, 2);
        assert_eq!(a.nodes.len(), b.nodes.len());
        for (na, nb) in a.nodes.iter().zip(b.nodes.iter()) {
            assert!((na.pos - nb.pos).length() < 1e-4);
        }
    }

    #[test]
    fn project_behind_camera_returns_none() {
        let cam = OrbitCamera::default();
        let behind = cam.eye() + (cam.eye() - cam.target).normalize() * 50.0;
        assert!(cam.project_to_screen(behind, 1.5).is_none());
    }

    #[test]
    fn pick_node_hits_origin_node() {
        let cam = OrbitCamera::default();
        let nodes = vec![CloudNode {
            id: "n0".into(),
            label: "Origin".into(),
            kind: "concept".into(),
            ring: CloudRing::Core,
            docs: vec![],
            evidence: vec![],
            share: 2,
            degree: 1,
            size: 1.5,
            pos: Vec3::ZERO,
            target_radius: 10.0,
        }];
        assert_eq!(cam.pick_node(&nodes, 0.5, 0.5, 1.6, 0.05), Some(0));
        assert_eq!(cam.pick_node(&nodes, 0.05, 0.05, 1.6, 0.05), None);
    }
}
