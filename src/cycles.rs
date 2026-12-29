//! Review file dependencies using the same syntax pass on both Git snapshots.
//! Compare paths rather than transient node IDs. Iterative Kosaraju avoids
//! exhausting the Windows thread stack on large generated dependency chains.
use crate::graph::{Edge, Graph};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, VecDeque};

#[derive(Serialize)]
pub struct Comparison {
    pub strict: Report,
    pub inclusive: Report,
}
#[derive(Default, Serialize)]
pub struct Report {
    pub components: usize,
    pub before: usize,
    pub new_pairs: usize,
    pub internal_pairs: usize,
    pub paths: Vec<Witness>,
}
#[derive(Serialize)]
pub struct Witness {
    pub internal: bool,
    pub steps: Vec<Step>,
}
#[derive(Serialize)]
pub struct Step {
    pub from: String,
    pub to: String,
    pub line: usize,
    pub kind: &'static str,
    pub proof: &'static str,
}

fn guessed(e: &Edge) -> bool {
    matches!(
        e.proof,
        "member"
            | "inferred"
            | "namespace"
            | "wasm-export"
            | "native-type"
            | "source-pair"
            | "command-arg"
            | "ffi-call"
    )
}

fn pairs(g: &Graph, strict: bool) -> BTreeMap<(usize, usize), usize> {
    let owner = g.file_index();
    let mut pairs = BTreeMap::new();
    for (i, e) in g.edges.iter().enumerate() {
        let (a, b) = (owner[e.a], owner[e.b]);
        if a == b
            || g.files[a].diff.status == "D"
            || g.files[b].diff.status == "D"
            || strict && guessed(e)
        {
            continue;
        }
        let score = |edge: &Edge| (guessed(edge), edge.kind != "import", edge.line);
        let id = pairs.entry((a, b)).or_insert(i);
        if score(e) < score(&g.edges[*id]) {
            *id = i;
        }
    }
    pairs
}
fn adjacency(n: usize, pairs: &BTreeMap<(usize, usize), usize>) -> Vec<Vec<usize>> {
    let mut adj = vec![vec![]; n];
    for &(a, b) in pairs.keys() {
        adj[a].push(b)
    }
    adj
}
fn components(adj: &[Vec<usize>]) -> (Vec<usize>, usize) {
    let n = adj.len();
    let mut rev = vec![vec![]; n];
    for (u, row) in adj.iter().enumerate() {
        for &v in row {
            rev[v].push(u)
        }
    }
    let mut visited = vec![false; n];
    let mut order = Vec::with_capacity(n);
    for start in 0..n {
        if visited[start] {
            continue;
        }
        visited[start] = true;
        let mut stack = vec![(start, 0)];
        while let Some((u, k)) = stack.pop() {
            if k == adj[u].len() {
                order.push(u);
                continue;
            }
            stack.push((u, k + 1));
            let v = adj[u][k];
            if !visited[v] {
                visited[v] = true;
                stack.push((v, 0));
            }
        }
    }
    let mut labels = vec![usize::MAX; n];
    let mut count = 0;
    for seed in order.into_iter().rev() {
        if labels[seed] != usize::MAX {
            continue;
        }
        let mut stack = vec![seed];
        labels[seed] = seed;
        let mut size = 0;
        while let Some(u) = stack.pop() {
            size += 1;
            for &v in &rev[u] {
                if labels[v] == usize::MAX {
                    labels[v] = seed;
                    stack.push(v)
                }
            }
        }
        count += usize::from(size > 1);
    }
    (labels, count)
}
fn witness(adj: &[Vec<usize>], labels: &[usize], a: usize, b: usize) -> Vec<usize> {
    let mut parent = vec![usize::MAX; adj.len()];
    parent[b] = b;
    let mut queue = VecDeque::from([b]);
    while let Some(u) = queue.pop_front() {
        if u == a {
            break;
        }
        for &v in &adj[u] {
            if labels[v] == labels[a] && parent[v] == usize::MAX {
                parent[v] = u;
                queue.push_back(v);
            }
        }
    }
    let mut route = vec![a];
    let mut u = a;
    while u != b {
        u = parent[u];
        route.push(u)
    }
    route.push(a);
    route.reverse();
    route
}
fn report(base: &Graph, head: &Graph, strict: bool) -> Report {
    let old = pairs(base, strict);
    let current = pairs(head, strict);
    let adj = adjacency(head.files.len(), &current);
    let (labels, components_now) = components(&adj);
    let (prev, before) = components(&adjacency(base.files.len(), &old));
    let index: HashMap<_, _> = base
        .files
        .iter()
        .enumerate()
        .map(|(i, f)| (f.path.as_str(), i))
        .collect();
    let map: Vec<_> = head
        .files
        .iter()
        .map(|f| index.get(f.path.as_str()).copied())
        .collect();
    let mut r = Report {
        before,
        components: components_now,
        ..Default::default()
    };
    let mut remaining = 4096usize;
    let mut changes = vec![];
    for &(a, b) in current.keys() {
        if labels[a] != labels[b] {
            continue;
        }
        let internal = if let (Some(x), Some(y)) = (map[a], map[b]) {
            if old.contains_key(&(x, y)) {
                continue;
            }
            prev[x] == prev[y]
        } else {
            false
        };
        if internal {
            r.internal_pairs += 1
        } else {
            r.new_pairs += 1
        }
        changes.push((internal, a, b));
    }
    changes.sort_unstable();
    // Count every pair but bound the cost and serialized size of example routes.
    for (internal, a, b) in changes.into_iter().take(64) {
        if remaining == 0 {
            break;
        }
        let route = witness(&adj, &labels, a, b);
        remaining = remaining.saturating_sub(route.len() - 1);
        let steps = route
            .windows(2)
            .map(|p| {
                let e = &head.edges[current[&(p[0], p[1])]];
                Step {
                    from: head.files[p[0]].path.clone(),
                    to: head.files[p[1]].path.clone(),
                    line: e.line,
                    kind: e.kind,
                    proof: e.proof,
                }
            })
            .collect();
        r.paths.push(Witness { internal, steps });
    }
    r
}
pub fn compare(base: &Graph, head: &Graph) -> Comparison {
    Comparison {
        strict: report(base, head, true),
        inclusive: report(base, head, false),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn deep_chain_and_return_path() {
        let n = 20000;
        let mut adj: Vec<_> = (0..n)
            .map(|i| if i + 1 < n { vec![i + 1] } else { vec![] })
            .collect();
        assert_eq!(components(&adj).1, 0);
        adj[n - 1].push(0);
        let (labels, count) = components(&adj);
        assert_eq!(count, 1);
        assert_eq!(witness(&adj, &labels, n - 1, 0).len(), n + 1);
    }
}
