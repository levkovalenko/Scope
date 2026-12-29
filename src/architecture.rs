//! Deterministic Louvain clustering on the undirected projection of cross-file dependencies.
//! Directory names and file names are used only for display, never to choose the partition.
use crate::graph::{Edge, Graph};
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Default, Serialize)]
pub struct Architecture {
    pub membership: Vec<Option<usize>>,
    pub groups: usize,
    pub isolated: usize,
    pub pairs: usize,
    pub modularity: f64,
}

type Matrix = Vec<BTreeMap<usize, f64>>;

fn weight(e: &Edge) -> f64 {
    match e.proof {
        "ts" | "pyright" | "rust-analyzer" | "clangd" => 3.0,
        "member" | "inferred" | "namespace" | "command-arg" | "source-pair" | "native-type"
        | "wasm-export" | "ffi-call" => 0.25,
        _ if e.kind == "import" => 1.0,
        _ => 2.0,
    }
}

// One Louvain pass. Each proposed move is compared to re-inserting v into
// its current community. Loops count towards strength but cancel for a move.
fn move_nodes(matrix: &Matrix) -> (Vec<usize>, usize) {
    let n = matrix.len();
    let degree: Vec<f64> = matrix.iter().map(|row| row.values().sum()).collect();
    let mass: f64 = degree.iter().sum();
    let mut total = degree.clone();
    let mut owner = (0..n).collect::<Vec<_>>();
    if mass == 0. {
        return (owner, n);
    }
    for _ in 0..24 {
        let mut changed = false;
        for (v, row) in matrix.iter().enumerate() {
            if row.is_empty() {
                continue;
            }
            let current = owner[v];
            total[current] -= degree[v];
            let mut to = BTreeMap::new();
            for (&u, w) in row {
                if u != v {
                    *to.entry(owner[u]).or_insert(0.) += w;
                }
            }
            let score = |c: usize, weight: f64| weight - degree[v] * total[c] / mass;
            let mut best = current;
            let mut gain = score(current, *to.get(&current).unwrap_or(&0.));
            for (c, w) in to {
                let x = score(c, w);
                if x > gain + 1e-10 {
                    best = c;
                    gain = x;
                }
            }
            total[best] += degree[v];
            owner[v] = best;
            changed |= best != current;
        }
        if !changed {
            break;
        }
    }
    // A bridge moving to another community may leave two disjoint pieces.
    // Renumber connected pieces separately before contraction.
    let mut ids = vec![usize::MAX; n];
    let mut count = 0;
    for start in 0..n {
        if ids[start] != usize::MAX {
            continue;
        }
        let mut stack = vec![start];
        ids[start] = count;
        while let Some(v) = stack.pop() {
            for &u in matrix[v].keys() {
                if owner[v] == owner[u] && ids[u] == usize::MAX {
                    ids[u] = count;
                    stack.push(u);
                }
            }
        }
        count += 1;
    }
    (ids, count)
}

fn cluster(mut matrix: Matrix) -> Architecture {
    let n = matrix.len();
    let mut membership: Vec<_> = matrix
        .iter()
        .enumerate()
        .map(|(i, row)| (!row.is_empty()).then_some(i))
        .collect();
    let isolated = membership.iter().filter(|x| x.is_none()).count();
    let pairs = matrix.iter().map(|r| r.len()).sum::<usize>() / 2;
    loop {
        let (part, count) = move_nodes(&matrix);
        if count == matrix.len() {
            break;
        }
        for v in membership.iter_mut().flatten() {
            *v = part[*v];
        }
        let mut next = vec![BTreeMap::new(); count];
        for (i, row) in matrix.into_iter().enumerate() {
            for (j, w) in row {
                *next[part[i]].entry(part[j]).or_default() += w;
            }
        }
        matrix = next;
    }
    let mass: f64 = matrix.iter().flat_map(|r| r.values()).sum();
    let mut modularity = 0.;
    let mut renumber = vec![0; n];
    let mut groups = 0;
    for (i, row) in matrix.iter().enumerate() {
        if row.is_empty() {
            continue;
        }
        renumber[i] = groups;
        groups += 1;
        modularity += row.get(&i).copied().unwrap_or_default() / mass
            - (row.values().sum::<f64>() / mass).powi(2);
    }
    for v in membership.iter_mut().flatten() {
        *v = renumber[*v];
    }
    Architecture {
        membership,
        groups,
        isolated,
        pairs,
        modularity,
    }
}
pub fn detect(g: &Graph) -> Architecture {
    let file = g.file_index();
    let mut pairs = BTreeMap::new();
    for e in &g.edges {
        let (a, b) = (file[e.a], file[e.b]);
        if a == b || g.files[a].diff.status == "D" || g.files[b].diff.status == "D" {
            continue;
        }
        *pairs.entry((a.min(b), a.max(b))).or_insert(0.) += weight(e);
    }
    let mut matrix = vec![BTreeMap::new(); g.files.len()];
    for ((a, b), w) in pairs {
        // Repeated calls saturate, so a long test or a hot utility cannot dominate by volume.
        let w = w.min(12.0).sqrt();
        matrix[a].insert(b, w);
        matrix[b].insert(a, w);
    }
    cluster(matrix)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bridge_is_weaker_than_dense_communities() {
        let mut m = vec![BTreeMap::new(); 7];
        for (i, j) in [(0, 2), (0, 4), (2, 4), (1, 3), (3, 5), (5, 1), (4, 5)] {
            let w = if (i, j) == (4, 5) { 0.5 } else { 2. };
            m[i].insert(j, w);
            m[j].insert(i, w);
        }
        let a = cluster(m);
        assert_eq!(
            a.membership,
            [Some(0), Some(1), Some(0), Some(1), Some(0), Some(1), None]
        );
        assert_eq!(a.groups, 2);
        assert_eq!(a.isolated, 1);
        assert_eq!(a.pairs, 7);
        assert!(a.modularity > 0.4);
    }
    #[test]
    fn disconnected_files_never_make_a_component() {
        let a = cluster(vec![BTreeMap::new(); 10]);
        assert_eq!(a.groups, 0);
        assert_eq!(a.isolated, 10);
        assert_eq!(a.modularity, 0.);
    }
}
