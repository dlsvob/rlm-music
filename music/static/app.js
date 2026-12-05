/**
 * app.js — Ego-graph frontend for rlm-music.
 *
 * Interaction model:
 *   1. Search for an artist → results dropdown
 *   2. Tap a result → fetch their ego-graph (1-hop neighborhood)
 *   3. Tap a neighbor node → that node becomes the new center, graph transitions
 *   4. Breadcrumb trail tracks navigation history (back-navigation)
 *
 * Desktop: graph on the left, detail panel on the right.
 * Mobile (<=640px): graph full-screen, detail in a bottom sheet.
 * Auto-detected via window.innerWidth, rechecked on resize.
 */

// ── DOM refs ──

const searchInput   = document.getElementById("search-input");
const searchBtn     = document.getElementById("search-btn");
const searchResults = document.getElementById("search-results");
const graphSvg      = document.getElementById("graph-svg");
const emptyState    = document.getElementById("empty-state");
const detailPanel   = document.getElementById("detail-panel");
const detailClose   = document.getElementById("detail-close");
const detailContent = document.getElementById("detail-content");
const bottomSheet   = document.getElementById("bottom-sheet");
const bottomSheetContent = document.getElementById("bottom-sheet-content");
const statsBar      = document.getElementById("stats-bar");
const overlay       = document.getElementById("overlay");
const overlayText   = document.getElementById("overlay-text");
const legendEl      = document.getElementById("legend");
const hopsSelect    = document.getElementById("hops-select");

// ── State ──

let simulation = null;       // D3 force simulation
let egoData    = null;       // current {center, nodes, links}


// ── Responsive helpers ──

/** True if the viewport is phone-sized. */
function isMobile() { return window.innerWidth <= 640; }


// ── Overlay helpers ──

function showOverlay(text) {
  overlayText.textContent = text;
  overlay.classList.remove("hidden");
}
function hideOverlay() { overlay.classList.add("hidden"); }


// ── Edge type visibility (collaboration hidden by default) ──
const EDGE_DEFAULTS = {
  influenced_by: true,
  member_of: true,
  collaboration: true,
  teacher_of: true,
  subgroup: true,
  supporting: true,
  founder: true,
  tribute: true,
  personal: true,
  is_person: true,
  named_after: true,
};

// Restore user's saved legend preferences, falling back to defaults
const edgeVisibility = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem("rlm-edge-vis"));
    if (saved) return { ...EDGE_DEFAULTS, ...saved };
  } catch {}
  return { ...EDGE_DEFAULTS };
})();


// ══════════════════════════════════════════════════════════════
// Search
// ══════════════════════════════════════════════════════════════

async function doSearch() {
  const q = searchInput.value.trim();
  if (!q) return;

  showOverlay(`Searching "${q}"...`);

  try {
    const resp = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
    const data = await resp.json();
    hideOverlay();

    if (!data.length) {
      searchResults.innerHTML = '<div class="search-item" style="color:var(--text-muted)">No results</div>';
      searchResults.classList.remove("hidden");
      return;
    }

    searchResults.innerHTML = data.map(a => `
      <div class="search-item" data-mbid="${a.mbid}" data-name="${esc(a.name)}">
        <div class="search-item-name">${esc(a.name)}</div>
        <div class="search-item-meta">${a.type || "Artist"}${a.country ? " · " + a.country : ""}${a.disambiguation ? " · " + esc(a.disambiguation) : ""}</div>
      </div>
    `).join("");

    searchResults.classList.remove("hidden");

    // Tap a result → navigate to that artist's ego-graph
    searchResults.querySelectorAll(".search-item").forEach(el => {
      el.addEventListener("click", () => {
        searchResults.classList.add("hidden");
        searchInput.value = el.dataset.name;
        navigateTo(el.dataset.mbid, el.dataset.name);
      });
    });

  } catch (err) {
    hideOverlay();
    searchResults.innerHTML = `<div class="search-item" style="color:var(--red)">Error: ${err.message}</div>`;
    searchResults.classList.remove("hidden");
  }
}

searchBtn.addEventListener("click", doSearch);
searchInput.addEventListener("keydown", e => { if (e.key === "Enter") doSearch(); });

// Changing hop count re-fetches the current artist's ego-graph
hopsSelect.addEventListener("change", () => {
  if (egoData?.center) navigateTo(egoData.center.mbid, egoData.center.name);
});

// Close dropdown on outside click
document.addEventListener("click", e => {
  if (!searchResults.contains(e.target) && e.target !== searchInput && e.target !== searchBtn) {
    searchResults.classList.add("hidden");
  }
});


// ══════════════════════════════════════════════════════════════
// Ego-graph navigation
// ══════════════════════════════════════════════════════════════

/**
 * Navigate to an artist: fetch their ego-graph and render it.
 */
async function navigateTo(mbid, name) {
  const hops = hopsSelect.value;
  showOverlay(`Loading ${name || "artist"}...${hops >= 2 ? " (expanding neighbors)" : ""}`);

  try {
    const hops = hopsSelect.value;
    const resp = await fetch(`/api/ego/${mbid}?hops=${hops}`);
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      throw new Error(err?.detail || "Failed to load artist");
    }
    egoData = await resp.json();
  } catch (err) {
    hideOverlay();
    alert("Error: " + err.message);
    return;
  }

  // Remember this artist so we reload here next time
  const displayName = egoData.center?.name || name || mbid;
  localStorage.setItem("rlm-music-last", JSON.stringify({ mbid, name: displayName }));
  searchInput.value = displayName;

  hideOverlay();
  emptyState.classList.add("hidden");
  renderEgoGraph(egoData);
  showDetail(egoData.center);
  loadStats();
}

// ══════════════════════════════════════════════════════════════
// D3 ego-graph rendering
// ══════════════════════════════════════════════════════════════

function renderEgoGraph(data) {
  const svg = d3.select("#graph-svg");
  svg.selectAll("*").remove();

  const width  = graphSvg.clientWidth;
  const height = graphSvg.clientHeight;
  const mobile = isMobile();

  if (!data.nodes || !data.nodes.length) return;

  const centerMbid = data.center?.mbid;
  const nodeById = new Map(data.nodes.map(n => [n.mbid, n]));

  // All links where both endpoints exist in the node set
  const allLinks = data.links.filter(l =>
    nodeById.has(l.source) && nodeById.has(l.target)
  );

  // Drop nodes with no edges in this view (except the center)
  const connectedIds = new Set();
  connectedIds.add(centerMbid);
  for (const l of allLinks) { connectedIds.add(l.source); connectedIds.add(l.target); }
  data.nodes = data.nodes.filter(n => connectedIds.has(n.mbid));

  // Container group for zoom/pan
  const g = svg.append("g");
  const zoom = d3.zoom()
    .scaleExtent([0.3, 5])
    // Plain drag pans; Shift+drag is reserved for the box zoom below.
    .filter(e => !e.shiftKey)
    .on("zoom", e => g.attr("transform", e.transform));
  svg.call(zoom);

  // Disable double-tap zoom on mobile (conflicts with node tap)
  svg.on("dblclick.zoom", null);

  // ── Shift+drag box zoom ──
  // Hand-rolled rather than d3.brush: the brush treats a held Shift as a
  // command to lock the selection to one axis, which would make every
  // Shift-drag a thin strip instead of a box.
  const bandRect = svg.append("rect")
    .attr("class", "zoom-band")
    .style("display", "none");

  let bandOrigin = null;

  svg.on("mousedown.boxzoom", event => {
    if (!event.shiftKey) return;
    event.preventDefault();
    bandOrigin = d3.pointer(event, svg.node());
    bandRect.style("display", null)
      .attr("x", bandOrigin[0]).attr("y", bandOrigin[1])
      .attr("width", 0).attr("height", 0);
  });

  svg.on("mousemove.boxzoom", event => {
    if (!bandOrigin) return;
    const [mx, my] = d3.pointer(event, svg.node());
    bandRect
      .attr("x", Math.min(bandOrigin[0], mx))
      .attr("y", Math.min(bandOrigin[1], my))
      .attr("width",  Math.abs(mx - bandOrigin[0]))
      .attr("height", Math.abs(my - bandOrigin[1]));
  });

  svg.on("mouseup.boxzoom", event => {
    if (!bandOrigin) return;
    const [mx, my] = d3.pointer(event, svg.node());
    const [ox, oy] = bandOrigin;
    bandOrigin = null;
    bandRect.style("display", "none");

    // The rectangle is in screen space; invert it through the current
    // transform to get the region's coordinates in the graph's own space.
    const t = d3.zoomTransform(svg.node());
    const [x0, y0] = t.invert([Math.min(ox, mx), Math.min(oy, my)]);
    const [x1, y1] = t.invert([Math.max(ox, mx), Math.max(oy, my)]);
    const boxW = x1 - x0, boxH = y1 - y0;
    if (boxW < 2 || boxH < 2) return;  // ignore a stray shift-click

    const k = Math.min(5, 0.9 * Math.min(width / boxW, height / boxH));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;

    svg.transition().duration(500).call(
      zoom.transform,
      d3.zoomIdentity.translate(width / 2, height / 2).scale(k).translate(-cx, -cy)
    );
  });

  // Releasing outside the canvas would otherwise leave the band stuck on.
  svg.on("mouseleave.boxzoom", () => {
    if (!bandOrigin) return;
    bandOrigin = null;
    bandRect.style("display", "none");
  });

  // ── Links ──
  const link = g.append("g").selectAll("line")
    .data(allLinks).join("line")
    .attr("class", d => `link ${d.rel_type}`)
    .attr("stroke-width", 1.2);

  // ── Nodes ──
  const node = g.append("g").selectAll("g")
    .data(data.nodes).join("g")
    .attr("class", d => {
      let cls = "node";
      if (d.mbid === centerMbid) cls += " center selected";
      const t = (d.artist_type || "").toLowerCase();
      if (["group", "orchestra", "choir"].includes(t)) cls += " group";
      else if (t === "person") cls += " person";
      else cls += " other";
      return cls;
    })
    .call(d3.drag()
      // Shift+drag is box zoom, even when the gesture starts over a node.
      .filter(e => !e.shiftKey)
      .on("start", dragStarted)
      .on("drag", dragged)
      .on("end", dragEnded));

  // Circle — center node is larger
  const baseR = mobile ? 12 : 8;
  const centerR = mobile ? 18 : 16;
  node.append("circle")
    .attr("r", d => d.mbid === centerMbid ? centerR : (d.name ? baseR : 5));

  // Label
  node.filter(d => d.name).append("text")
    .attr("dy", d => (d.mbid === centerMbid ? centerR + 10 : baseR + 10))
    .text(d => d.name.length > 20 ? d.name.slice(0, 18) + "..." : d.name);

  // Edge-count badge for nodes that have more edges than shown here
  node.filter(d => {
    const visibleCount = allLinks.filter(l => {
      const src = typeof l.source === "object" ? l.source.mbid : l.source;
      const tgt = typeof l.target === "object" ? l.target.mbid : l.target;
      return src === d.mbid || tgt === d.mbid;
    }).length;
    return d.total_edges && d.total_edges > visibleCount && d.mbid !== centerMbid;
  }).append("text")
    .attr("class", "edge-badge")
    .attr("dy", -baseR - 4)
    .text(d => `+${d.total_edges}`);

  // ── Node interactions ──
  // Click a neighbor → navigate to it (re-center the graph).
  // Click the center node → no-op (already centered).
  node.on("click", (event, d) => {
    event.stopPropagation();
    if (d.mbid !== centerMbid) {
      navigateTo(d.mbid, d.name);
    }
  });

  // Background click → close detail (desktop only).
  // On mobile the bottom sheet is the primary UI — don't close it on background tap,
  // otherwise there's no way to reopen it without tapping the center node.
  svg.on("click", () => {
    if (!isMobile()) closeDetail();
  });

  // ── Force simulation ──
  // Position the center node in the visible graph area, accounting for
  // the detail panel (320px sidebar on desktop) or bottom sheet (mobile).
  // This ensures the selected artist is visually centered in the usable viewport.
  const centerNode = data.nodes.find(n => n.mbid === centerMbid);
  if (centerNode) {
    if (mobile) {
      // On mobile, the bottom sheet covers roughly the lower 40% of the screen.
      // Place the center node in the upper portion of the viewport.
      centerNode.fx = width / 2;
      centerNode.fy = height * 0.35;
    } else {
      // On desktop, the detail panel is 320px on the right side.
      // Center the node in the remaining graph area (left of the panel).
      const panelWidth = 320;
      const graphAreaWidth = width - panelWidth;
      centerNode.fx = graphAreaWidth / 2;
      centerNode.fy = height / 2;
    }
  }

  if (simulation) simulation.stop();

  simulation = d3.forceSimulation(data.nodes)
    .force("link", d3.forceLink(allLinks).id(d => d.mbid).distance(mobile ? 90 : 110))
    .force("charge", d3.forceManyBody().strength(mobile ? -250 : -350))
    .force("center", d3.forceCenter(centerNode ? centerNode.fx : width / 2, centerNode ? centerNode.fy : height / 2).strength(0.05))
    .force("collision", d3.forceCollide().radius(d => d.mbid === centerMbid ? centerR + 8 : baseR + 6))
    .on("tick", () => {
      link
        .attr("x1", d => d.source.x).attr("y1", d => d.source.y)
        .attr("x2", d => d.target.x).attr("y2", d => d.target.y);
      node.attr("transform", d => `translate(${d.x},${d.y})`);
    });

  // Apply initial edge-type visibility (hides collaboration by default)
  applyVisibility(data, centerMbid, link, node);

  // Render legend
  renderLegend();
}


// ── Drag ──

function dragStarted(event, d) {
  if (!event.active) simulation.alphaTarget(0.3).restart();
  d.fx = d.x; d.fy = d.y;
}
function dragged(event, d) { d.fx = event.x; d.fy = event.y; }
function dragEnded(event, d) {
  if (!event.active) simulation.alphaTarget(0);
  // Keep center node pinned, release others
  if (egoData && d.mbid === egoData.center?.mbid) return;
  d.fx = null; d.fy = null;
}


// ══════════════════════════════════════════════════════════════
// Detail panel / bottom sheet
// ══════════════════════════════════════════════════════════════

/** Show artist detail in the appropriate container (panel or sheet). */
function showDetail(artistNode) {
  if (!artistNode) return;

  const html = buildDetailHtml(artistNode);

  if (isMobile()) {
    bottomSheetContent.innerHTML = html;
    bottomSheet.classList.remove("hidden");
    document.getElementById("info-btn")?.classList.add("hidden");
    wireDetailLinks(bottomSheetContent);
  } else {
    detailContent.innerHTML = html;
    detailPanel.classList.remove("hidden");
    wireDetailLinks(detailContent);
  }
}

/** Close both detail containers. On mobile, show the reopen button. */
function closeDetail() {
  detailPanel.classList.add("hidden");
  bottomSheet.classList.add("hidden");
  if (isMobile()) {
    document.getElementById("info-btn")?.classList.remove("hidden");
  }
}

detailClose.addEventListener("click", closeDetail);

// "i" button on mobile to reopen the bottom sheet after dismissal
document.getElementById("info-btn")?.addEventListener("click", () => {
  if (egoData?.center) {
    showDetail(egoData.center);
    document.getElementById("info-btn")?.classList.add("hidden");
  }
});

// Swipe down anywhere on the bottom sheet to collapse it.
// Tracks whether the gesture is a downward swipe vs normal scroll —
// only triggers if the sheet is scrolled to the top (can't scroll further up).
let sheetTouchY = 0;
let sheetScrolledToTop = false;
bottomSheet.addEventListener("touchstart", e => {
  sheetTouchY = e.touches[0].clientY;
  // Check if the sheet content is scrolled to the top — if so, a downward
  // drag should collapse the sheet rather than trying to scroll further
  sheetScrolledToTop = bottomSheet.scrollTop <= 0;
});
bottomSheet.addEventListener("touchend", e => {
  const dy = e.changedTouches[0].clientY - sheetTouchY;
  if (sheetScrolledToTop && dy > 40) closeDetail();
});

/** Build the detail HTML for an artist node from the ego-graph data. */
function buildDetailHtml(node) {
  if (!node) return "";

  let years = "";
  if (node.begin_year) years = `${node.begin_year}`;
  if (node.end_year) years += `–${node.end_year}`;
  else if (years) years += "–present";

  // Center artist header with album expand chevron
  let html = `<div class="detail-item-wrapper">`;
  html += `<div class="detail-header detail-item" data-mbid="${node.mbid}" data-name="${esc(node.name || node.mbid)}">`;
  html += `<button class="album-toggle" data-mbid="${node.mbid}" data-name="${esc(node.name || node.mbid)}" aria-label="Show albums" title="Show albums">&#9654;</button>`;
  html += `<h2><span class="detail-item-name">${esc(node.name || node.mbid)}</span></h2>`;
  html += `<button class="wiki-btn" data-name="${esc(node.name || node.mbid)}" title="Wikipedia">W</button>`;
  html += `</div>`;
  html += `<div class="album-list hidden" data-mbid="${node.mbid}"></div>`;
  html += `</div>`;

  html += `<div class="detail-meta">`;
  if (node.artist_type) html += node.artist_type;
  if (node.country) html += ` · ${node.country}`;
  if (years) html += ` · ${years}`;
  html += `</div>`;

  if (node.genres?.length) {
    html += `<div class="detail-genres">${node.genres.map(g => `<span class="genre-tag">${esc(g)}</span>`).join("")}</div>`;
  }

  // Group edges by relationship type and direction
  if (egoData) {
    const mbid = node.mbid;
    const sections = groupEdges(mbid, egoData);
    for (const [title, items] of sections) {
      if (!items.length) continue;
      html += `<div class="detail-section"><h3>${title}</h3>`;
      for (const item of items) {
        const yr = item.begin_year ? ` (${item.begin_year})` : "";
        // Orange dot for unexpanded nodes to hint "tap to explore"
        const dot = (!item.expanded && item.mbid !== mbid) ? '<span class="expand-dot"></span>' : '';
        // Each artist gets a wrapper: the artist row (with album chevron) + a collapsible album sub-list
        html += `<div class="detail-item-wrapper">`;
        html += `<div class="detail-item" data-mbid="${item.mbid}" data-name="${esc(item.name)}">`;
        html += `<button class="album-toggle" data-mbid="${item.mbid}" data-name="${esc(item.name)}" aria-label="Show albums" title="Show albums">&#9654;</button>`;
        html += `${dot}<span class="detail-item-name">${esc(item.name)}${yr}</span>`;
        html += `</div>`;
        html += `<div class="album-list hidden" data-mbid="${item.mbid}"></div>`;
        html += `</div>`;
      }
      html += `</div>`;
    }
  }

  return html;
}

/**
 * Group the ego-graph edges around a specific artist into labeled sections.
 * Returns an array of [title, items[]] pairs.
 */
function groupEdges(mbid, data) {
  const nodeMap = new Map(data.nodes.map(n => [n.mbid, n]));
  const groups = {
    "Influenced by": [],
    "Influenced": [],
    "Member of": [],
    "Members": [],
    "Collaborators": [],
    "Taught by": [],
    "Teachers": [],
    "Subgroups": [],
    "Parent group": [],
    "Supporting musician for": [],
    "Supported by": [],
    "Founded": [],
    "Founder": [],
    "Tribute to": [],
    "Tributes": [],
    "Personal": [],
    "Same person": [],
    "Named after": [],
  };

  for (const link of data.links) {
    const src = typeof link.source === "object" ? link.source.mbid : link.source;
    const tgt = typeof link.target === "object" ? link.target.mbid : link.target;
    const rt  = link.rel_type;

    let otherMbid = null;
    let direction = null;

    if (src === mbid) { otherMbid = tgt; direction = "outgoing"; }
    else if (tgt === mbid) { otherMbid = src; direction = "incoming"; }
    else continue;

    const other = nodeMap.get(otherMbid);
    if (!other) continue;

    const item = {
      mbid: other.mbid,
      name: other.name || other.mbid,
      begin_year: other.begin_year,
      expanded: other.expanded,
    };

    if (rt === "influenced_by") {
      if (direction === "outgoing") groups["Influenced by"].push(item);
      else groups["Influenced"].push(item);
    } else if (rt === "member_of") {
      if (direction === "outgoing") groups["Member of"].push(item);
      else groups["Members"].push(item);
    } else if (rt === "collaboration") {
      groups["Collaborators"].push(item);
    } else if (rt === "teacher_of") {
      if (direction === "outgoing") groups["Taught by"].push(item);
      else groups["Teachers"].push(item);
    } else if (rt === "subgroup") {
      if (direction === "outgoing") groups["Subgroups"].push(item);
      else groups["Parent group"].push(item);
    } else if (rt === "supporting") {
      if (direction === "outgoing") groups["Supporting musician for"].push(item);
      else groups["Supported by"].push(item);
    } else if (rt === "founder") {
      if (direction === "outgoing") groups["Founded"].push(item);
      else groups["Founder"].push(item);
    } else if (rt === "tribute") {
      if (direction === "outgoing") groups["Tribute to"].push(item);
      else groups["Tributes"].push(item);
    } else if (rt === "personal") {
      groups["Personal"].push(item);
    } else if (rt === "is_person") {
      groups["Same person"].push(item);
    } else if (rt === "named_after") {
      groups["Named after"].push(item);
    }
  }

  return Object.entries(groups);
}

/** Wire click handlers on detail items: name navigates, chevron toggles albums, W opens Wikipedia. */
function wireDetailLinks(container) {
  // Wikipedia button opens the artist's page inline
  container.querySelectorAll(".wiki-btn").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openWikipedia(btn.dataset.name);
    });
  });

  // Clicking the artist name shows Wikipedia first, then re-centers on back
  container.querySelectorAll(".detail-item-name").forEach(el => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const item = el.closest(".detail-item");
      openWikipediaAndNavigate(item.dataset.name, item.dataset.mbid);
    });
  });

  // Clicking the chevron toggles the album sub-list
  container.querySelectorAll(".album-toggle").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const mbid = btn.dataset.mbid;
      const name = btn.dataset.name;
      const wrapper = btn.closest(".detail-item-wrapper");
      const albumList = wrapper.querySelector(".album-list");

      // Toggle open/closed
      const isOpen = !albumList.classList.contains("hidden");
      if (isOpen) {
        albumList.classList.add("hidden");
        btn.classList.remove("open");
        return;
      }

      // Open it
      albumList.classList.remove("hidden");
      btn.classList.add("open");

      // If already loaded, don't re-fetch
      if (albumList.dataset.loaded) return;

      // Lazy-load albums from the API
      albumList.innerHTML = '<div class="album-loading">Loading albums...</div>';
      fetch(`/api/artist/${mbid}/releases`)
        .then(resp => {
          if (!resp.ok) throw new Error("Failed to load");
          return resp.json();
        })
        .then(releases => {
          albumList.dataset.loaded = "1";
          if (!releases.length) {
            albumList.innerHTML = '<div class="album-loading">No albums found</div>';
            return;
          }
          albumList.innerHTML = releases.map(r => {
            const yr = r.year ? `<span class="album-year">${r.year}</span>` : "";
            if (r.wikipedia_url) {
              return `<div class="album-item"><a class="album-wiki-link" href="${esc(r.wikipedia_url)}">${esc(r.title)}</a>${yr}</div>`;
            }
            return `<div class="album-item"><span>${esc(r.title)}</span>${yr}</div>`;
          }).join("");

          // Wire album links to open Wikipedia in the modal overlay
          albumList.querySelectorAll(".album-wiki-link").forEach(a => {
            a.addEventListener("click", (e) => {
              e.preventDefault();
              showWikipediaModal(a.href, null);
            });
          });
        })
        .catch(() => {
          albumList.innerHTML = '<div class="album-loading">Could not load albums</div>';
        });
    });
  });
}


// ══════════════════════════════════════════════════════════════
// Legend
// ══════════════════════════════════════════════════════════════

/**
 * Hide/show links and orphaned nodes based on edgeVisibility state.
 * A node is hidden if it's not the center and ALL its links are hidden.
 */
function applyVisibility(data, centerMbid, linkSel, nodeSel) {
  // Hide links whose rel_type is toggled off
  linkSel.classed("edge-hidden", d => !edgeVisibility[d.rel_type]);

  // Determine which nodes are connected by at least one visible edge
  const connectedMbids = new Set();
  connectedMbids.add(centerMbid);

  data.links.forEach(l => {
    if (!edgeVisibility[l.rel_type]) return;
    const src = typeof l.source === "object" ? l.source.mbid : l.source;
    const tgt = typeof l.target === "object" ? l.target.mbid : l.target;
    connectedMbids.add(src);
    connectedMbids.add(tgt);
  });

  // Hide nodes that have no visible edges (except center)
  nodeSel.classed("edge-hidden", d => d.mbid !== centerMbid && !connectedMbids.has(d.mbid));
}

function renderLegend() {
  const items = [
    { type: "influenced_by", label: "Influenced by",      color: "var(--edge-influenced)",  dashed: false },
    { type: "member_of",     label: "Member of",          color: "var(--edge-member)",      dashed: false },
    { type: "collaboration", label: "Collaboration",      color: "var(--edge-collab)",      dashed: true },
    { type: "teacher_of",    label: "Teacher",            color: "var(--edge-teacher)",     dashed: false },
    { type: "subgroup",      label: "Subgroup",           color: "var(--edge-subgroup)",    dashed: false },
    { type: "supporting",    label: "Supporting musician", color: "var(--edge-supporting)", dashed: true },
    { type: "founder",       label: "Founder",            color: "var(--edge-founder)",     dashed: false },
    { type: "tribute",       label: "Tribute",            color: "var(--edge-tribute)",     dashed: true },
    { type: "personal",      label: "Personal",           color: "var(--edge-personal)",    dashed: true },
    { type: "is_person",     label: "Same person",        color: "var(--edge-is-person)",   dashed: true },
    { type: "named_after",   label: "Named after",        color: "var(--edge-named-after)", dashed: true },
  ];

  legendEl.innerHTML = items.map(it => {
    const on = edgeVisibility[it.type];
    const swatchClass = it.dashed ? "legend-swatch dashed" : "legend-swatch";
    const swatchStyle = it.dashed ? "" : `style="background:${it.color}"`;
    return `<div class="legend-toggle${on ? "" : " off"}" data-type="${it.type}">
      <div class="${swatchClass}" ${swatchStyle}></div>${it.label}
    </div>`;
  }).join("");

  // Click handlers — toggle visibility and re-apply
  legendEl.querySelectorAll(".legend-toggle").forEach(el => {
    el.addEventListener("click", () => {
      const type = el.dataset.type;
      edgeVisibility[type] = !edgeVisibility[type];
      el.classList.toggle("off", !edgeVisibility[type]);
      try { localStorage.setItem("rlm-edge-vis", JSON.stringify(edgeVisibility)); } catch {}

      // Re-apply visibility to existing graph elements
      if (egoData) {
        const svg = d3.select("#graph-svg");
        const linkSel = svg.selectAll(".link");
        const nodeSel = svg.selectAll(".node");
        applyVisibility(egoData, egoData.center?.mbid, linkSel, nodeSel);
      }
    });
  });
}


// ══════════════════════════════════════════════════════════════
// Stats
// ══════════════════════════════════════════════════════════════

async function loadStats() {
  try {
    const resp = await fetch("/api/stats");
    const data = await resp.json();
    if (data.has_data) {
      statsBar.textContent = `${data.artists_named} artists · ${data.edges} edges`;
    }
  } catch { /* ignore */ }
}


// ══════════════════════════════════════════════════════════════
// Utility
// ══════════════════════════════════════════════════════════════

function esc(str) {
  const d = document.createElement("div");
  d.textContent = str;
  return d.innerHTML;
}

// ── Wikipedia modal DOM refs ──
const wikiModal   = document.getElementById("wiki-modal");
const wikiIframe  = document.getElementById("wiki-modal-iframe");
const wikiExtLink = document.getElementById("wiki-modal-ext");
const wikiBackBtn = document.getElementById("wiki-modal-back");
const wikiCloseBtn = document.getElementById("wiki-modal-close");

// Stores the callback to run when "Back" is pressed in the Wikipedia modal.
// If null, back just closes the modal (no navigation side-effect).
let wikiOnBack = null;

/**
 * Show a Wikipedia URL in the full-screen modal overlay.
 *
 * Uses Wikipedia's mobile-optimized domain (en.m.wikipedia.org) for
 * cleaner rendering inside the iframe.
 *
 * @param {string} url - The Wikipedia URL to display.
 * @param {Function|null} onBack - Optional callback to run when back is pressed.
 *                                  If null, back simply closes the modal.
 */
function showWikipediaModal(url, onBack) {
  // Rewrite to mobile Wikipedia for better fit in the iframe
  const mobileUrl = url.replace("//en.wikipedia.org/", "//en.m.wikipedia.org/");
  const desktopUrl = url.replace("//en.m.wikipedia.org/", "//en.wikipedia.org/");

  wikiIframe.src = mobileUrl;
  wikiExtLink.href = desktopUrl;
  wikiOnBack = onBack || null;

  // Show/hide the back button depending on whether there's a back action
  wikiBackBtn.style.display = onBack ? "" : "none";

  wikiModal.classList.remove("hidden");
}

/**
 * Close the Wikipedia modal, clear its iframe, and run the onBack
 * callback if one was provided. Every dismiss path (×, backdrop click,
 * back button) triggers navigation so the graph re-centers on the artist.
 */
function closeWikiModal() {
  const cb = wikiOnBack;
  wikiModal.classList.add("hidden");
  wikiIframe.src = "about:blank";
  wikiOnBack = null;
  if (cb) cb();
}

// Wire modal buttons once (they persist in the DOM across uses)
wikiCloseBtn.addEventListener("click", closeWikiModal);
wikiBackBtn.addEventListener("click", closeWikiModal);

// Click on the backdrop (outside the modal box) closes the modal
wikiModal.addEventListener("click", (e) => {
  if (e.target === wikiModal) closeWikiModal();
});

/**
 * Resolve an artist name to a Wikipedia URL via opensearch, then show it inline.
 * Back button restores the current detail view.
 */
async function openWikipedia(name) {
  if (!name) return;
  const url = await resolveWikipediaUrl(name);
  showWikipediaModal(url, null);
}

/**
 * Show Wikipedia for an artist, then navigate to their ego-graph on back.
 * This is the main click flow: click node → read about them → back → graph re-centers.
 */
async function openWikipediaAndNavigate(name, mbid) {
  if (!name) return;
  const url = await resolveWikipediaUrl(name);
  showWikipediaModal(url, () => {
    navigateTo(mbid, name);
  });
}

/**
 * Resolve an artist/topic name to a Wikipedia URL via the opensearch API.
 */
async function resolveWikipediaUrl(name) {
  const fallback = `https://en.wikipedia.org/wiki/Special:Search/${encodeURIComponent(name)}`;
  try {
    const resp = await fetch(
      `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(name)}&limit=1&namespace=0&format=json&origin=*`
    );
    const data = await resp.json();
    return data[3]?.[0] || fallback;
  } catch {
    return fallback;
  }
}


// ══════════════════════════════════════════════════════════════
// First-visit guided tour
// ══════════════════════════════════════════════════════════════

const TOUR_SEEN_KEY = "rlm-tour-done";

// Each step highlights one element. A null selector dims the whole screen
// and centers the card — used for gestures that have no control to point at.
const TOUR_STEPS = [
  {
    target: null,
    title: "Welcome to rlm-music",
    text: "This maps how musicians are connected — who influenced whom, who played in which band, who collaborated with whom. Here is how to use it.",
  },
  {
    target: "#search-area",
    title: "Search for an artist",
    text: "Type any musician or band and pick them from the list. Their connections load around them.",
  },
  {
    target: "#hops-label",
    title: "Choose how far to look",
    text: "Hops sets how many levels of connections to show. 1 is the artist's immediate circle; higher numbers reach further out, but take longer to load.",
  },
  {
    target: "#graph-container",
    title: "Explore the graph",
    text: "Circles are artists and lines are relationships. Click any neighbor to make them the new center, or drag a circle to pull it out of the tangle.",
  },
  {
    target: null,
    title: "Zoom into a region",
    text: "Scroll to zoom and drag the background to pan. To zoom into one cluster, hold Shift and drag a box around it.",
  },
  {
    target: "#legend",
    title: "Filter the connections",
    text: "Each relationship type has its own color. Click one in the legend to hide or show it — the graph remembers your choices next time.",
  },
  {
    target: "#ask-panel",
    title: "Ask a question",
    text: "This button opens a bot that can answer questions about using the app, and about how these musicians are connected.",
  },
  {
    target: "#chat-panel",
    title: "Message Dan",
    text: "This one opens a direct line to Dan, who built the app. Use it for anything the bot cannot answer, and for bugs and ideas.",
  },
];

const tourEl        = document.getElementById("tour");
const tourSpotlight = document.getElementById("tour-spotlight");
const tourCard      = document.getElementById("tour-card");
const tourProgress  = document.getElementById("tour-progress");
const tourTitle     = document.getElementById("tour-title");
const tourText      = document.getElementById("tour-text");
const tourBack      = document.getElementById("tour-back");
const tourNext      = document.getElementById("tour-next");

let tourIndex = 0;

/** Position the spotlight and card for the step at tourIndex. */
function showTourStep() {
  const step = TOUR_STEPS[tourIndex];
  const last = tourIndex === TOUR_STEPS.length - 1;

  tourProgress.textContent = `Step ${tourIndex + 1} of ${TOUR_STEPS.length}`;
  tourTitle.textContent = step.title;
  tourText.textContent = step.text;
  tourBack.disabled = tourIndex === 0;
  tourNext.textContent = last ? "Start exploring" : "Next";

  // A step's element can be missing (the legend before a graph has drawn,
  // say), in which case fall back to the centered, targetless treatment.
  const el = step.target ? document.querySelector(step.target) : null;
  const rect = el?.getBoundingClientRect();

  if (!rect || !rect.width || !rect.height) {
    tourSpotlight.classList.add("no-target");
  } else {
    const pad = 6;
    tourSpotlight.classList.remove("no-target");
    tourSpotlight.style.left   = `${rect.left - pad}px`;
    tourSpotlight.style.top    = `${rect.top - pad}px`;
    tourSpotlight.style.width  = `${rect.width + pad * 2}px`;
    tourSpotlight.style.height = `${rect.height + pad * 2}px`;
  }

  // On phones the card is docked to the bottom by the stylesheet, so leave
  // its position alone — inline coordinates would fight those rules.
  if (isMobile()) return;

  if (!rect || !rect.width || !rect.height) {
    tourCard.style.left = `${(window.innerWidth - tourCard.offsetWidth) / 2}px`;
    tourCard.style.top  = `${(window.innerHeight - tourCard.offsetHeight) / 2}px`;
    return;
  }

  // Prefer the card below the highlighted element, flipping above when it
  // would run off the bottom, then clamp both axes into the viewport.
  const gap = 14;
  const cardW = tourCard.offsetWidth, cardH = tourCard.offsetHeight;
  let top = rect.bottom + gap;
  if (top + cardH > window.innerHeight - 8) top = rect.top - gap - cardH;
  top = Math.max(8, Math.min(top, window.innerHeight - cardH - 8));

  let left = rect.left + rect.width / 2 - cardW / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - cardW - 8));

  tourCard.style.left = `${left}px`;
  tourCard.style.top  = `${top}px`;
}

function endTour() {
  tourEl.classList.add("hidden");
  try { localStorage.setItem(TOUR_SEEN_KEY, "1"); } catch {}
  window.removeEventListener("resize", showTourStep);
}

function startTour() {
  tourIndex = 0;
  tourEl.classList.remove("hidden");
  showTourStep();
  window.addEventListener("resize", showTourStep);
}

document.getElementById("tour-btn").addEventListener("click", startTour);

tourNext.addEventListener("click", () => {
  if (tourIndex === TOUR_STEPS.length - 1) endTour();
  else { tourIndex++; showTourStep(); }
});
tourBack.addEventListener("click", () => {
  if (tourIndex > 0) { tourIndex--; showTourStep(); }
});


// ══════════════════════════════════════════════════════════════
// Init — if the DB has a seed artist, navigate to it on load
// ══════════════════════════════════════════════════════════════

// Default artist to load on first visit (before any search)
const DEFAULT_ARTIST = { name: "The Byrds", mbid: "2819834e-4e08-47b0-a2c4-b7672318e8f0" };

async function init() {
  loadStats();

  // Restore last-viewed artist from localStorage
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem("rlm-music-last"));
  } catch { /* bad or missing data */ }

  const artist = saved?.mbid ? saved : DEFAULT_ARTIST;
  // Awaited so the tour highlights a drawn graph, not an empty canvas.
  await navigateTo(artist.mbid, artist.name);

  let seen = false;
  try { seen = localStorage.getItem(TOUR_SEEN_KEY) === "1"; } catch {}
  if (!seen) startTour();
}

init();


// ══════════════════════════════════════════════════════════════
// Ask panel — questions answered by Claude
// ══════════════════════════════════════════════════════════════
// Unlike the Message Dan panel below, this one is ungated and keeps no
// server-side state: the whole conversation lives here and is replayed
// to /api/ask on each question.

const askPanel   = document.getElementById("ask-panel");
const askToggle  = document.getElementById("ask-toggle");
const askMsgs    = document.getElementById("ask-messages");
const askInput   = document.getElementById("ask-input");
const askSend    = document.getElementById("ask-send");

let askHistory = [];      // [{role, content}] sent back as context
let askInFlight = false;

/** Append a message bubble and keep the newest in view. */
function addAskMsg(text, cls) {
  const el = document.createElement("div");
  el.className = `ask-msg ${cls}`;
  el.textContent = text;
  askMsgs.appendChild(el);
  askMsgs.scrollTop = askMsgs.scrollHeight;
  return el;
}

async function sendQuestion() {
  const question = askInput.value.trim();
  if (!question || askInFlight) return;

  askInput.value = "";
  addAskMsg(question, "you");
  askInFlight = true;
  askSend.disabled = true;
  const pending = addAskMsg("Thinking...", "bot pending");

  try {
    const resp = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question,
        history: askHistory,
        artist_context: egoData?.center?.name || null,
      }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) throw new Error(data?.detail || "Could not get an answer.");

    pending.remove();
    addAskMsg(data.answer, "bot");
    askHistory.push({ role: "user", content: question });
    askHistory.push({ role: "assistant", content: data.answer });
  } catch (err) {
    pending.remove();
    addAskMsg(err.message, "error");
  } finally {
    askInFlight = false;
    askSend.disabled = false;
    askInput.focus();
  }
}

askSend.addEventListener("click", sendQuestion);
askInput.addEventListener("keydown", e => { if (e.key === "Enter") sendQuestion(); });

askToggle.addEventListener("click", () => {
  // The two panels occupy the same corner, so only one is open at a time.
  chatPanel.classList.add("chat-collapsed");
  stopChatPolling();
  askPanel.classList.remove("chat-collapsed");
  if (!askMsgs.children.length) {
    addAskMsg("Ask me how to use this app, or anything about how these musicians are connected.", "bot");
  }
  askInput.focus();
});

document.getElementById("ask-close").addEventListener("click", () => {
  askPanel.classList.add("chat-collapsed");
});


// ══════════════════════════════════════════════════════════════
// Chat panel — visitor-to-host messaging via Telegram
// ══════════════════════════════════════════════════════════════
// Visitors type messages here; they're forwarded to the host (Dan) via
// a Telegram bot. Dan replies in Telegram, and the visitor's browser
// polls for new replies every few seconds.

const chatPanel       = document.getElementById("chat-panel");
const chatToggle      = document.getElementById("chat-toggle");
const chatMessages    = document.getElementById("chat-messages");
const chatInput       = document.getElementById("chat-input");
const chatSend        = document.getElementById("chat-send");
const chatPassInput   = document.getElementById("chat-passphrase");
const chatPassBtn     = document.getElementById("chat-passphrase-btn");
const chatPassGate    = document.getElementById("chat-passphrase-gate");
const chatNameInput   = document.getElementById("chat-name");
const chatNameBtn     = document.getElementById("chat-name-btn");
const chatNameGate    = document.getElementById("chat-name-gate");
const chatInputArea   = document.getElementById("chat-input-area");

// Conversation ID persisted in localStorage — ties all messages from
// this browser to one thread so Dan sees them grouped.
let chatConversationId = "";
try { chatConversationId = localStorage.getItem("rlm-chat-conv") || ""; } catch {}
if (!chatConversationId) {
  chatConversationId = crypto.randomUUID();
  try { localStorage.setItem("rlm-chat-conv", chatConversationId); } catch {}
}

// Highest message ID we've seen — used as a watermark for polling so
// we only fetch messages newer than the last one displayed.
let chatLastSeenId = 0;

// Polling interval handle — started after the panel opens and the
// passphrase is accepted; cleared when the panel collapses.
let chatPollTimer = null;

// Passphrase and visitor name stored in localStorage so they only enter once
let chatPassphrase = "";
let chatVisitorName = "";
try { chatPassphrase = localStorage.getItem("rlm-chat-pass") || ""; } catch {}
try { chatVisitorName = localStorage.getItem("rlm-chat-name") || ""; } catch {}

// Skip completed gates on load
if (chatPassphrase && chatVisitorName) {
  chatPassGate.classList.add("hidden");
  chatInputArea.classList.remove("hidden");
} else if (chatPassphrase) {
  chatPassGate.classList.add("hidden");
  chatNameGate.classList.remove("hidden");
}

// Toggle chat panel open/closed
chatToggle.addEventListener("click", () => {
  // The two panels occupy the same corner, so only one is open at a time.
  askPanel.classList.add("chat-collapsed");
  chatPanel.classList.remove("chat-collapsed");
  if (chatPassphrase && chatVisitorName) {
    chatInput.focus();
    startChatPolling();
  } else if (chatPassphrase) {
    chatNameInput.focus();
  } else {
    chatPassInput.focus();
  }
});

document.getElementById("chat-close").addEventListener("click", () => {
  chatPanel.classList.add("chat-collapsed");
  stopChatPolling();
});

// Submit passphrase — advances to name gate
function submitPassphrase() {
  const val = chatPassInput.value.trim();
  if (!val) return;
  chatPassphrase = val;
  try { localStorage.setItem("rlm-chat-pass", val); } catch {}
  chatPassGate.classList.add("hidden");
  chatNameGate.classList.remove("hidden");
  chatNameInput.focus();
}
chatPassBtn.addEventListener("click", submitPassphrase);
chatPassInput.addEventListener("keydown", e => { if (e.key === "Enter") submitPassphrase(); });

// Submit name — server validates it, then shows the chat input
async function submitName() {
  const val = chatNameInput.value.trim();
  if (!val) return;
  // Quick check against server to validate the name
  try {
    const resp = await fetch("/api/chat/validate-name", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Chat-Passphrase": chatPassphrase,
      },
      body: JSON.stringify({ name: val }),
    });
    if (resp.status === 401) {
      // Passphrase was wrong — reset both gates
      chatPassphrase = "";
      try { localStorage.removeItem("rlm-chat-pass"); } catch {}
      chatNameGate.classList.add("hidden");
      chatPassGate.classList.remove("hidden");
      chatPassInput.value = "";
      chatPassInput.focus();
      return;
    }
    if (resp.status === 403) {
      chatNameInput.value = "";
      chatNameInput.placeholder = "Name not recognized";
      return;
    }
    if (!resp.ok) return;
  } catch {
    return;
  }
  chatVisitorName = val;
  try { localStorage.setItem("rlm-chat-name", val); } catch {}
  chatNameGate.classList.add("hidden");
  chatInputArea.classList.remove("hidden");
  chatInput.focus();
  startChatPolling();
}
chatNameBtn.addEventListener("click", submitName);
chatNameInput.addEventListener("keydown", e => { if (e.key === "Enter") submitName(); });

/**
 * Build a context string about the currently viewed artist, included
 * in the message to give Dan context about what the visitor is looking at.
 */
function getArtistContext() {
  if (!egoData?.center) return null;
  const c = egoData.center;
  const ctx = { name: c.name, type: c.artist_type, country: c.country, genres: c.genres };
  if (c.begin_year) ctx.years = `${c.begin_year}–${c.end_year || "present"}`;
  const neighbors = (egoData.nodes || [])
    .filter(n => n.mbid !== c.mbid)
    .map(n => n.name)
    .slice(0, 20);
  if (neighbors.length) ctx.related_artists = neighbors;
  return JSON.stringify(ctx);
}

/**
 * Append a message bubble to the chat panel.
 * role is 'visitor' (right-aligned, accent) or 'host' (left-aligned, dim).
 */
function appendChatBubble(role, text) {
  const div = document.createElement("div");
  div.className = `chat-msg ${role}`;
  div.textContent = text;
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return div;
}

/**
 * Poll the server for new messages (Dan's replies).
 * Only fetches messages newer than chatLastSeenId.
 */
async function pollForReplies() {
  try {
    const resp = await fetch(
      `/api/chat/poll/${chatConversationId}?after=${chatLastSeenId}`,
      { headers: { "X-Chat-Passphrase": chatPassphrase } }
    );
    if (!resp.ok) return;
    const data = await resp.json();
    for (const msg of data.messages) {
      // Only display messages we haven't rendered yet
      if (msg.id > chatLastSeenId) {
        appendChatBubble(msg.role, msg.text);
        chatLastSeenId = msg.id;
      }
    }
  } catch {
    // Network blip — will retry on next poll cycle
  }
}

function startChatPolling() {
  if (chatPollTimer) return;
  pollForReplies();
  chatPollTimer = setInterval(pollForReplies, 3000);
}

function stopChatPolling() {
  if (chatPollTimer) {
    clearInterval(chatPollTimer);
    chatPollTimer = null;
  }
}

/**
 * Send the visitor's message to the server, which forwards it to
 * Dan via Telegram. The message is immediately displayed locally.
 */
async function sendChatMessage() {
  const text = chatInput.value.trim();
  if (!text) return;

  chatInput.value = "";
  appendChatBubble("visitor", text);
  chatInput.disabled = true;
  chatSend.disabled = true;

  try {
    const resp = await fetch("/api/chat/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Chat-Passphrase": chatPassphrase,
      },
      body: JSON.stringify({
        conversation_id: chatConversationId,
        text: text,
        visitor_name: chatVisitorName,
        artist_context: getArtistContext(),
      }),
    });

    if (resp.status === 401) {
      appendChatBubble("host", "Invalid passphrase. Please re-enter.");
      chatPassphrase = "";
      try { localStorage.removeItem("rlm-chat-pass"); } catch {}
      chatInputArea.classList.add("hidden");
      chatPassGate.classList.remove("hidden");
      chatPassInput.value = "";
      chatPassInput.focus();
      stopChatPolling();
      return;
    }

    if (!resp.ok) {
      appendChatBubble("host", `Error: ${resp.statusText}`);
      return;
    }

    const data = await resp.json();
    // Update watermark so polling doesn't re-show our own message
    if (data.message_id) chatLastSeenId = data.message_id;

    // Start polling if not already running (Dan might reply)
    startChatPolling();

  } catch (err) {
    appendChatBubble("host", `Connection error: ${err.message}`);
  } finally {
    chatInput.disabled = false;
    chatSend.disabled = false;
    chatInput.focus();
  }
}

chatSend.addEventListener("click", sendChatMessage);
chatInput.addEventListener("keydown", e => { if (e.key === "Enter") sendChatMessage(); });
