// File Light: a disk usage sunburst for DSM, built only on File Station's own WebAPI.
// Everything is read as the signed-in user (File Station checks each path against that user's permissions),
// so the package needs no service, no root and no extra shared-folder grants.
(function () {
    "use strict";

    var RINGS = 4;            // rings drawn around the middle
    var HUB = 58, RING_W = 46;
    var MIN_SWEEP = 0.006;    // radians; thinner arcs are not drawn
    var EXPAND_FRACTION = 0.01; // a folder is opened one level further only when it is at least this share of the focus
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
        root = { path: "", name: "All shared folders", isdir: true, size: null, kids: null, parent: null, items: 0, count: null, mtime: null };
        nodes[""] = root;
    }
    function child(parent, path, name, isdir, size) {
        var n = nodes[path];
        if (n) { return n; }
        n = { path: path, name: name, isdir: isdir, size: isdir ? null : size, kids: null, parent: parent, items: 0, count: null, mtime: null };
        nodes[path] = n;
        return n;
    }

    var kidPromises = {}, sizePromises = {};

    function listAll(path) {
        var out = [];
        function page(offset) {
            return limited(function () {
                return api("SYNO.FileStation.List", 2, "list", {
                    folder_path: path, additional: JSON.stringify(["size", "time"]), limit: String(PAGE), offset: String(offset)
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
            p = limited(function () { return api("SYNO.FileStation.List", 2, "list_share", { limit: "1000", additional: JSON.stringify(["time"]) }); }).then(function (d) {
                return (d.shares || []).map(function (s) {
                    var c = child(root, s.path, s.name, true, null);
                    c.mtime = s.additional && s.additional.time ? s.additional.time.mtime : null;
                    return c;
                });
            });
        } else {
            p = listAll(node.path).then(function (files) {
                return files.map(function (f) {
                    var sz = f.additional && typeof f.additional.size === "number" ? f.additional.size : 0;
                    var c = child(node, f.path, f.name, !!f.isdir, sz);
                    c.mtime = f.additional && f.additional.time ? f.additional.time.mtime : null;
                    return c;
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
                    root.count = kids.reduce(function (a, k) { return a + (k.count || 0); }, 0);
                    return sizes.reduce(function (a, b) { return a + b; }, 0);
                });
            });
        } else {
            p = dirSize(node.path).then(function (st) { node.count = (st.num_dir || 0) + (st.num_file || 0); return st.total_size; });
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

    var rafId = 0;
    function scheduleRender() {
        if (rafId) { return; }
        rafId = requestAnimationFrame(function () { rafId = 0; render(); });
    }

    function track(promise) {
        pending++;
        updateBusy();
        return promise.then(function (v) { pending--; updateBusy(); scheduleRender(); return v; },
            function (e) { pending--; lastError = e.message; updateBusy(); scheduleRender(); });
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

    // ---- icons (Material Icons, Apache License 2.0, inlined so nothing is fetched) ---------------------------------------
    var ICONS = {
        arrow_back: "M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z",
        home: "M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z",
        refresh: "M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z",
        chevron_right: "M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z",
        expand_more: "M16.59 8.59L12 13.17 7.41 8.59 6 10l6 6 6-6z"
    };
    var NS = "http://www.w3.org/2000/svg";
    function icon(name) {
        var s = document.createElementNS(NS, "svg");
        s.setAttribute("viewBox", "0 0 24 24");
        s.setAttribute("class", "i");
        s.setAttribute("aria-hidden", "true");
        var p = document.createElementNS(NS, "path");
        p.setAttribute("d", ICONS[name]);
        s.appendChild(p);
        return s;
    }
    Array.prototype.forEach.call(document.querySelectorAll("[data-icon]"), function (b) { b.appendChild(icon(b.getAttribute("data-icon"))); });

    // ---- helpers ----------------------------------------------------------------------------------------------------
    var svg = document.getElementById("chart");
    var rowsEl = document.getElementById("rows");
    var crumbs = document.getElementById("crumbs");
    var tip = document.getElementById("tip");

    function fmt(b) {
        if (b === null || b === undefined) { return "..."; }
        var u = ["B", "kB", "MB", "GB", "TB", "PB"], i = 0;
        while (b >= 1000 && i < u.length - 1) { b /= 1000; i++; }
        return (i === 0 ? String(b) : b.toFixed(b >= 100 ? 0 : 1)) + " " + u[i];
    }
    function items(n) {
        if (n.count === null || n.count === undefined) { return n.isdir ? "..." : ""; }
        return n.count + (n.count === 1 ? " item" : " items");
    }
    function ago(sec) {
        if (!sec) { return ""; }
        var days = Math.floor((Date.now() / 1000 - sec) / 86400);
        if (days <= 0) { return "Today"; }
        if (days === 1) { return "Yesterday"; }
        if (days < 60) { return days + " days"; }
        if (days < 730) { return Math.round(days / 30) + " months"; }
        return Math.round(days / 365) + " years";
    }
    function pctText(n) { return n < 0.5 ? "0" : String(Math.round(n)); }

    // ---- chart --------------------------------------------------------------------------------------------------------
    var arcEls = {}, rowEls = {};

    function hueAt(angle) { return (130 + 360 * angle / (Math.PI * 2)) % 360; }
    function color(angleMid, depth) { return "hsl(" + hueAt(angleMid).toFixed(0) + ",68%," + Math.max(34, 62 - (depth - 1) * 7) + "%)"; }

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

    function sortedBySize(node) {
        return (node.kids || []).filter(function (k) { return k.size !== null && k.size > 0; })
            .sort(function (a, b) { return b.size - a.size; });
    }

    function layout(node, a0, a1, depth, out) {
        if (depth > RINGS || !node.kids) { return; }
        var kids = sortedBySize(node);
        var sum = kids.reduce(function (s, k) { return s + k.size; }, 0);
        var total = Math.max(node.size || 0, sum);
        if (total <= 0) { return; }
        var angle = a0, span = a1 - a0;
        kids.forEach(function (k) {
            var sweep = span * k.size / total;
            if (sweep >= MIN_SWEEP) {
                out.push({ node: k, depth: depth, a0: angle, a1: angle + sweep });
                if (k.isdir) { layout(k, angle, angle + sweep, depth + 1, out); }
            }
            angle += sweep;
        });
    }

    function renderChart() {
        while (svg.firstChild) { svg.removeChild(svg.firstChild); }
        arcEls = {};
        var arcs = [];
        layout(focus, 0, Math.PI * 2, 1, arcs);
        arcs.forEach(function (a) {
            var p = document.createElementNS(NS, "path");
            p.setAttribute("d", arcPath(HUB + (a.depth - 1) * RING_W, HUB + a.depth * RING_W, a.a0, a.a1));
            p.setAttribute("fill", color((a.a0 + a.a1) / 2, a.depth));
            if (!a.node.isdir) { p.setAttribute("class", "file"); }
            p.addEventListener("mouseenter", function (e) { setHover(a.node, e); });
            p.addEventListener("mousemove", moveTip);
            p.addEventListener("mouseleave", function () { setHover(null); });
            p.addEventListener("click", function () { if (a.node.isdir) { go(a.node); } else { select(a.node); } });
            arcEls[a.node.path] = p;
            svg.appendChild(p);
        });
        var hub = document.createElementNS(NS, "circle");
        hub.setAttribute("id", "hub");
        hub.setAttribute("r", HUB - 3);
        if (focus.parent) {
            hub.setAttribute("class", "up");
            hub.addEventListener("click", function () { go(focus.parent); });
        }
        svg.appendChild(hub);
        var t1 = document.createElementNS(NS, "text");
        t1.setAttribute("class", "t1"); t1.setAttribute("y", "5");
        t1.textContent = fmt(focus.size);
        svg.appendChild(t1);
    }

    // ---- tree table -----------------------------------------------------------------------------------------------
    var expanded = {}, selected = null, sortKey = "size", sortAsc = false;

    function cmp(a, b) {
        var r;
        if (sortKey === "name") { r = a.name.toLowerCase() < b.name.toLowerCase() ? -1 : (a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0); }
        else if (sortKey === "count") { r = (a.count || 0) - (b.count || 0); }
        else if (sortKey === "mtime") { r = (a.mtime || 0) - (b.mtime || 0); }
        else { r = (a.size || 0) - (b.size || 0); }
        return sortAsc ? r : -r;
    }

    function visibleRows(node, level, out) {
        (node.kids || []).slice().sort(cmp).forEach(function (k) {
            out.push({ node: k, level: level });
            if (k.isdir && expanded[k.path] && k.kids) { visibleRows(k, level + 1, out); }
        });
        return out;
    }

    function cell(cls, text) {
        var td = document.createElement("td");
        td.className = cls;
        td.textContent = text;
        return td;
    }

    function row(node, level, parentSize, isRoot) {
        var tr = document.createElement("tr");
        tr.className = "row" + (isRoot ? " rootrow" : "") + (selected === node ? " sel" : "");
        var nm = document.createElement("td");
        nm.className = "nm";
        var box = document.createElement("div");
        box.style.paddingLeft = (level * 16) + "px";
        var ex = document.createElement("button");
        ex.type = "button";
        ex.className = "exp" + (node.isdir && !isRoot ? "" : " none");
        if (node.isdir && !isRoot) {
            ex.appendChild(icon(expanded[node.path] ? "expand_more" : "chevron_right"));
            ex.addEventListener("click", function (e) { e.stopPropagation(); toggle(node); });
        }
        box.appendChild(ex);
        if (!isRoot) {
            var pct = parentSize > 0 && node.size !== null ? 100 * node.size / parentSize : 0;
            var chip = document.createElement("span");
            chip.className = "pct";
            chip.style.setProperty("--p", Math.min(100, pct).toFixed(1) + "%");
            chip.textContent = node.size === null ? "" : pctText(pct) + " %";
            box.appendChild(chip);
        }
        var name = document.createElement("span");
        name.className = "name";
        name.textContent = isRoot && node === root ? "All shared folders" : node.name;
        name.title = node.path || "/";
        box.appendChild(name);
        nm.appendChild(box);
        tr.appendChild(nm);
        tr.appendChild(cell("sz", fmt(node.size)));
        tr.appendChild(cell("ct", items(node)));
        tr.appendChild(cell("md", ago(node.mtime)));
        tr.addEventListener("click", function () { select(node); });
        tr.addEventListener("dblclick", function () { if (node.isdir && !isRoot) { go(node); } });
        tr.addEventListener("mouseenter", function (e) { setHover(node, e, true); });
        tr.addEventListener("mouseleave", function () { setHover(null); });
        rowEls[node.path] = tr;
        return tr;
    }

    function renderTree() {
        rowEls = {};
        var frag = document.createDocumentFragment();
        frag.appendChild(row(focus, 0, 0, true));
        visibleRows(focus, 0, []).forEach(function (r) {
            frag.appendChild(row(r.node, r.level, r.node.parent ? r.node.parent.size : 0, false));
        });
        while (rowsEl.firstChild) { rowsEl.removeChild(rowsEl.firstChild); }
        rowsEl.appendChild(frag);
        Array.prototype.forEach.call(document.querySelectorAll("#tree th"), function (th) {
            var k = th.getAttribute("data-sort");
            th.className = th.className.replace(/ ?(sorted|asc)/g, "");
            if (k === sortKey) { th.className += " sorted" + (sortAsc ? " asc" : ""); }
        });
    }

    function toggle(node) {
        if (expanded[node.path]) { delete expanded[node.path]; renderTree(); return; }
        expanded[node.path] = true;
        renderTree();
        track(ensureKids(node)).then(function () {
            if (!node.kids) { return; }
            node.kids.forEach(function (k) { if (k.isdir) { track(ensureSize(k)); } });
            renderTree();
        });
    }

    Array.prototype.forEach.call(document.querySelectorAll("#tree th"), function (th) {
        th.addEventListener("click", function () {
            var k = th.getAttribute("data-sort");
            if (sortKey === k) { sortAsc = !sortAsc; } else { sortKey = k; sortAsc = (k === "name"); }
            renderTree();
        });
    });

    // ---- selection, hover, tooltip ------------------------------------------------------------------------------
    var hovered = null;
    function setHover(node, e, fromRow) {
        if (hovered) {
            if (arcEls[hovered.path]) { arcEls[hovered.path].classList.remove("hl"); }
            if (rowEls[hovered.path]) { rowEls[hovered.path].classList.remove("hl"); }
        }
        hovered = node;
        if (!node) { tip.hidden = true; return; }
        if (arcEls[node.path]) { arcEls[node.path].classList.add("hl"); }
        if (rowEls[node.path] && !fromRow) { rowEls[node.path].classList.add("hl"); rowEls[node.path].scrollIntoView({ block: "nearest" }); }
        if (!fromRow && e) {
            while (tip.firstChild) { tip.removeChild(tip.firstChild); }
            var a = document.createElement("div"), b = document.createElement("div"), c = document.createElement("div");
            a.textContent = node.name + (node.isdir ? "/" : "");
            b.className = "p"; b.textContent = node.path;
            var pct = focus.size ? " (" + (100 * node.size / focus.size).toFixed(1) + "%)" : "";
            c.textContent = fmt(node.size) + pct + (node.isdir && node.count !== null ? ", " + items(node) : "");
            tip.appendChild(a); tip.appendChild(b); tip.appendChild(c);
            tip.hidden = false;
            moveTip(e);
        }
    }
    function moveTip(e) {
        var x = e.clientX + 14, y = e.clientY + 14;
        tip.style.left = Math.min(x, window.innerWidth - tip.offsetWidth - 8) + "px";
        tip.style.top = Math.min(y, window.innerHeight - tip.offsetHeight - 8) + "px";
    }
    function select(node) {
        selected = node;
        Array.prototype.forEach.call(rowsEl.children, function (tr) { tr.classList.remove("sel"); });
        if (rowEls[node.path]) { rowEls[node.path].classList.add("sel"); }
    }

    // ---- header and status --------------------------------------------------------------------------------------
    function renderCrumbs() {
        var chain = [];
        for (var n = focus; n; n = n.parent) { chain.unshift(n); }
        while (crumbs.firstChild) { crumbs.removeChild(crumbs.firstChild); }
        chain.forEach(function (n, i) {
            if (i > 0) {
                var s = document.createElement("span");
                s.className = "sep";
                s.appendChild(icon("chevron_right"));
                crumbs.appendChild(s);
            }
            var label = n === root ? "Shares" : n.name;
            var el = document.createElement(n === focus ? "span" : "button");
            if (n === focus) { el.className = "here"; } else { el.type = "button"; el.addEventListener("click", function () { go(n); }); }
            if (n === root) { el.appendChild(icon("home")); }
            el.appendChild(document.createTextNode(label));
            crumbs.appendChild(el);
        });
        document.getElementById("back").disabled = !focus.parent;
    }

    function render() {
        if (!focus) { return; }
        renderChart();
        renderTree();
        renderCrumbs();
        var st = document.getElementById("status");
        st.className = lastError ? "err" : "";
        st.textContent = lastError ? lastError : (pending ? "Measuring " + pending + " folder" + (pending === 1 ? "" : "s") + "..." : (focus.kids ? "Done" : ""));
    }

    function updateBusy() { /* progress shows in the status bar */ }

    document.getElementById("back").addEventListener("click", function () { if (focus.parent) { go(focus.parent); } });
    document.getElementById("refresh").addEventListener("click", function () {
        var path = focus ? focus.path : "";
        kidPromises = {}; sizePromises = {}; expanded = {}; selected = null;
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
