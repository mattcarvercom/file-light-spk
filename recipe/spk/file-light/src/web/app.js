// File Light: a disk usage sunburst for DSM, built only on File Station's own WebAPI.
// Everything is read as the signed-in user (File Station checks each path against that user's permissions),
// so the package needs no service, no root and no extra shared-folder grants.
(function () {
    "use strict";

    var RINGS = 3;            // rings drawn around the middle
    var HUB = 52, RING_W = 62;
    var MIN_SWEEP = 0.012;    // radians; thinner arcs are not drawn
    var EXPAND_FRACTION = 0.015; // a folder is opened one level further only when it is at least this share of the focus
    var CONCURRENCY = 6;
    var PAGE = 1000;

    // ---- DSM session ----------------------------------------------------------------------------------------------
    var token = "";
    var m = /[#&]t=([^&]*)/.exec(location.hash);
    if (m) { token = decodeURIComponent(m[1]); }
    if (!token) { try { token = window.parent._S("SynoToken") || ""; } catch (e) { /* not inside DSM */ } }
    try { history.replaceState(null, "", location.pathname + location.search); } catch (e) { /* srcdoc and similar */ }

    // ---- request queue: newest request first, a few at a time ----------------------------------------------------
    var active = 0, waiting = [];
    function pump() { while (active < CONCURRENCY && waiting.length) { waiting.shift()(); } }
    function limited(fn) {
        return new Promise(function (ok, fail) {
            waiting.unshift(function () {
                active++;
                fn().then(ok, fail).then(function () { active--; pump(); });
            });
            pump();
        });
    }

    function api(name, version, method, params) {
        var body = new URLSearchParams(Object.assign({ api: name, version: String(version), method: method }, params || {}));
        return fetch("/webapi/entry.cgi", {
            method: "POST", credentials: "same-origin",
            headers: { "X-SYNO-TOKEN": token, "Content-Type": "application/x-www-form-urlencoded" },
            body: body
        }).then(function (r) { return r.json(); }).then(function (j) {
            if (!j || j.success !== true) {
                var code = j && j.error ? j.error.code : 0;
                var e = new Error("DSM error " + code + " in " + name + "." + method);
                e.code = code;
                throw e;
            }
            return j.data;
        });
    }

    function wait(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }

    // ---- tree --------------------------------------------------------------------------------------------------------
    var nodes = {};
    var root;
    function makeRoot() {
        nodes = {};
        root = { path: "", name: "All shared folders", isdir: true, size: null, kids: null, parent: null, items: 0 };
        nodes[""] = root;
    }
    function child(parent, path, name, isdir, size) {
        var n = nodes[path];
        if (n) { return n; }
        n = { path: path, name: name, isdir: isdir, size: isdir ? null : size, kids: null, parent: parent, items: 0 };
        nodes[path] = n;
        return n;
    }

    var kidPromises = {}, sizePromises = {};

    function listAll(path) {
        var out = [];
        function page(offset) {
            return limited(function () {
                return api("SYNO.FileStation.List", 2, "list", {
                    folder_path: path, additional: JSON.stringify(["size"]), limit: String(PAGE), offset: String(offset)
                });
            }).then(function (d) {
                var files = d.files || [];
                out = out.concat(files);
                return (files.length === PAGE && out.length < d.total) ? page(offset + PAGE) : out;
            });
        }
        return page(0);
    }

    function ensureKids(node) {
        if (node.kids) { return Promise.resolve(node.kids); }
        if (kidPromises[node.path]) { return kidPromises[node.path]; }
        var p;
        if (node === root) {
            p = limited(function () { return api("SYNO.FileStation.List", 2, "list_share", { limit: "1000" }); }).then(function (d) {
                return (d.shares || []).map(function (s) { return child(root, s.path, s.name, true, null); });
            });
        } else {
            p = listAll(node.path).then(function (files) {
                return files.map(function (f) {
                    var sz = f.additional && typeof f.additional.size === "number" ? f.additional.size : 0;
                    return child(node, f.path, f.name, !!f.isdir, sz);
                });
            });
        }
        kidPromises[node.path] = p.then(function (kids) {
            node.kids = kids;
            node.items = kids.length;
            return kids;
        }, function (e) {
            delete kidPromises[node.path];
            throw e;
        });
        return kidPromises[node.path];
    }

    function dirSize(path) {
        return limited(function () { return api("SYNO.FileStation.DirSize", 2, "start", { path: JSON.stringify([path]) }); })
            .then(function (s) {
                var id = s.taskid;
                function poll(n) {
                    return limited(function () { return api("SYNO.FileStation.DirSize", 2, "status", { taskid: JSON.stringify(id) }); })
                        .then(function (st) {
                            if (st.finished) { return st; }
                            if (n > 600) { throw new Error("DirSize timed out for " + path); }
                            return wait(n < 5 ? 150 : 600).then(function () { return poll(n + 1); });
                        });
                }
                return poll(0).then(function (st) {
                    limited(function () { return api("SYNO.FileStation.DirSize", 2, "stop", { taskid: JSON.stringify(id) }); }).catch(function () { /* best effort */ });
                    return st;
                });
            });
    }

    function ensureSize(node) {
        if (node.size !== null) { return Promise.resolve(node.size); }
        if (sizePromises[node.path]) { return sizePromises[node.path]; }
        var p;
        if (node === root) {
            p = ensureKids(root).then(function (kids) {
                return Promise.all(kids.map(ensureSize)).then(function (sizes) {
                    return sizes.reduce(function (a, b) { return a + b; }, 0);
                });
            });
        } else {
            p = dirSize(node.path).then(function (st) { return st.total_size; });
        }
        sizePromises[node.path] = p.then(function (size) {
            node.size = size;
            return size;
        }, function (e) {
            delete sizePromises[node.path];
            node.failed = true;
            throw e;
        });
        return sizePromises[node.path];
    }

    // ---- scanning one focus -------------------------------------------------------------------------------------
    var focus = null, generation = 0, pending = 0, lastError = "";

    function track(promise) {
        pending++;
        updateBusy();
        return promise.then(function (v) { pending--; updateBusy(); render(); return v; },
            function (e) { pending--; lastError = e.message; updateBusy(); render(); });
    }

    function expand(node, depth, gen, focusSize) {
        return track(ensureKids(node)).then(function () {
            if (gen !== generation || !node.kids) { return; }
            var dirs = node.kids.filter(function (k) { return k.isdir; });
            return Promise.all(dirs.map(function (k) { return track(ensureSize(k)); })).then(function () {
                if (gen !== generation || depth >= RINGS) { return; }
                var limit = focusSize * EXPAND_FRACTION;
                return Promise.all(dirs.filter(function (k) { return k.size !== null && k.size >= limit && k.size > 0; })
                    .map(function (k) { return expand(k, depth + 1, gen, focusSize); }));
            });
        });
    }

    function go(node) {
        focus = node;
        var gen = ++generation;
        lastError = "";
        render();
        track(ensureSize(node)).then(function () {
            if (gen !== generation) { return; }
            render();
            var total = node.size || 0;
            return expand(node, 1, gen, total);
        });
    }

    // ---- drawing ----------------------------------------------------------------------------------------------------
    var NS = "http://www.w3.org/2000/svg";
    var svg = document.getElementById("chart");
    var list = document.getElementById("list").tBodies[0];
    var detail = document.getElementById("detail");
    var crumbs = document.getElementById("crumbs");

    function fmt(b) {
        if (b === null || b === undefined) { return "..."; }
        var u = ["B", "KB", "MB", "GB", "TB", "PB"], i = 0;
        while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
        return (i === 0 ? String(b) : b.toFixed(b >= 100 ? 0 : 1)) + " " + u[i];
    }

    function hueOf(top) { return (top * 137.508 + 215) % 360; }

    function color(node, hue, depth) {
        if (node.isdir) { return "hsl(" + hue + ",58%," + (46 + depth * 7) + "%)"; }
        return "hsl(" + hue + ",22%," + (62 + depth * 5) + "%)";
    }

    function polar(r, a) { return [Math.sin(a) * r, -Math.cos(a) * r]; }

    function arcPath(r0, r1, a0, a1) {
        var sweep = a1 - a0;
        if (sweep >= Math.PI * 2 - 1e-4) { a1 = a0 + Math.PI * 2 - 1e-4; sweep = a1 - a0; }
        var large = sweep > Math.PI ? 1 : 0;
        var p0 = polar(r1, a0), p1 = polar(r1, a1), p2 = polar(r0, a1), p3 = polar(r0, a0);
        function f(p) { return p[0].toFixed(2) + "," + p[1].toFixed(2); }
        return "M" + f(p0) + "A" + r1 + "," + r1 + " 0 " + large + " 1 " + f(p1) + "L" + f(p2) +
            "A" + r0 + "," + r0 + " 0 " + large + " 0 " + f(p3) + "Z";
    }

    function sortedKids(node) {
        return (node.kids || []).filter(function (k) { return k.size !== null && k.size > 0; })
            .sort(function (a, b) { return b.size - a.size; });
    }

    function layout(node, a0, a1, depth, hue, hueIndex, out) {
        if (depth > RINGS || !node.kids) { return; }
        var kids = sortedKids(node);
        var sum = kids.reduce(function (s, k) { return s + k.size; }, 0);
        var total = Math.max(node.size || 0, sum);
        if (total <= 0) { return; }
        var angle = a0, span = a1 - a0;
        kids.forEach(function (k, i) {
            var sweep = span * k.size / total;
            var h = hue, idx = hueIndex;
            if (span >= Math.PI * 2 * 0.9) { idx = i; h = hueOf(i); }   // a ring that fills the circle starts new colours
            if (sweep >= MIN_SWEEP) {
                out.push({ node: k, depth: depth, a0: angle, a1: angle + sweep, hue: h });
                if (k.isdir) { layout(k, angle, angle + sweep, depth + 1, h, idx, out); }
            }
            angle += sweep;
        });
    }

    function render() {
        if (!focus) { return; }
        while (svg.firstChild) { svg.removeChild(svg.firstChild); }
        var arcs = [];
        layout(focus, 0, Math.PI * 2, 1, 215, 0, arcs);
        arcs.forEach(function (a) {
            var p = document.createElementNS(NS, "path");
            p.setAttribute("d", arcPath(HUB + (a.depth - 1) * RING_W + 1, HUB + a.depth * RING_W - 1, a.a0, a.a1));
            p.setAttribute("fill", color(a.node, a.hue, a.depth));
            if (!a.node.isdir) { p.setAttribute("class", "file"); }
            p.addEventListener("mouseenter", function () { show(a.node); });
            p.addEventListener("mouseleave", function () { show(null); });
            p.addEventListener("click", function () { if (a.node.isdir) { go(a.node); } });
            svg.appendChild(p);
        });
        var hub = document.createElementNS(NS, "circle");
        hub.setAttribute("id", "hub");
        hub.setAttribute("r", HUB - 2);
        if (focus.parent) {
            hub.setAttribute("class", "up");
            hub.addEventListener("click", function () { go(focus.parent); });
        }
        svg.appendChild(hub);

        document.getElementById("center-name").textContent = focus === root ? "Shares" : focus.name;
        document.getElementById("center-size").textContent = focus.size === null ? "scanning..." : fmt(focus.size);
        document.getElementById("center-hint").textContent = focus.parent ? "click to go up" : "";

        renderList();
        renderCrumbs();
        var st = document.getElementById("status");
        st.className = lastError ? "err" : "";
        st.textContent = lastError ? lastError : (focus.kids
            ? focus.items + " items here" + (pending ? ", still measuring " + pending + " folder" + (pending === 1 ? "" : "s") : "")
            : "");
    }

    function renderList() {
        var kids = sortedKids(focus);
        var total = Math.max(focus.size || 0, 1);
        var frag = document.createDocumentFragment();
        kids.slice(0, 200).forEach(function (k, i) {
            var tr = document.createElement("tr");
            var nm = document.createElement("td"), sz = document.createElement("td");
            nm.className = "nm"; sz.className = "sz";
            var sw = document.createElement("span");
            sw.className = "sw";
            sw.style.background = color(k, hueOf(i), 1);
            nm.appendChild(sw);
            nm.appendChild(document.createTextNode(k.name + (k.isdir ? "/" : "")));
            sz.textContent = fmt(k.size) + "  " + (100 * k.size / total).toFixed(1) + "%";
            tr.appendChild(nm); tr.appendChild(sz);
            tr.addEventListener("mouseenter", function () { show(k); });
            tr.addEventListener("mouseleave", function () { show(null); });
            tr.addEventListener("click", function () { if (k.isdir) { go(k); } });
            frag.appendChild(tr);
        });
        while (list.firstChild) { list.removeChild(list.firstChild); }
        list.appendChild(frag);
    }

    function renderCrumbs() {
        var chain = [];
        for (var n = focus; n; n = n.parent) { chain.unshift(n); }
        while (crumbs.firstChild) { crumbs.removeChild(crumbs.firstChild); }
        chain.forEach(function (n, i) {
            if (i > 0) {
                var s = document.createElement("span");
                s.className = "sep"; s.textContent = "/";
                crumbs.appendChild(s);
            }
            var label = n === root ? "Shares" : n.name;
            if (n === focus) {
                var h = document.createElement("span");
                h.className = "here"; h.textContent = label;
                crumbs.appendChild(h);
            } else {
                var b = document.createElement("button");
                b.type = "button"; b.textContent = label;
                b.addEventListener("click", function () { go(n); });
                crumbs.appendChild(b);
            }
        });
    }

    function show(node) {
        while (detail.firstChild) { detail.removeChild(detail.firstChild); }
        if (!node) {
            var d = document.createElement("div");
            d.className = "muted";
            d.textContent = "Point at a ring to see what it is. Click a folder to zoom in, click the middle to go back up.";
            detail.appendChild(d);
            return;
        }
        var name = document.createElement("div");
        name.className = "name"; name.textContent = node.name + (node.isdir ? "/" : "");
        var path = document.createElement("div");
        path.className = "muted"; path.textContent = node.path || "/";
        var size = document.createElement("div");
        var pct = focus && focus.size ? " (" + (100 * node.size / focus.size).toFixed(1) + "% of " + (focus === root ? "all shares" : focus.name) + ")" : "";
        size.textContent = fmt(node.size) + pct;
        detail.appendChild(name); detail.appendChild(path); detail.appendChild(size);
        if (node.isdir && node.kids) {
            var it = document.createElement("div");
            it.className = "muted"; it.textContent = node.items + " items directly inside";
            detail.appendChild(it);
        }
    }

    function updateBusy() { document.getElementById("busy").hidden = pending === 0; }

    document.getElementById("refresh").addEventListener("click", function () {
        var path = focus ? focus.path : "";
        kidPromises = {}; sizePromises = {};
        makeRoot();
        if (path) {
            // walk back down to the folder that was open
            var parts = path.split("/").filter(Boolean), cur = root, acc = "";
            parts.forEach(function (p) { acc += "/" + p; cur = child(cur, acc, p, true, null); });
            go(cur);
        } else { go(root); }
    });

    makeRoot();
    go(root);
}());
