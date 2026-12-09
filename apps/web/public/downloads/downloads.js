// The downloads page. The HTML already links to releases/latest/download/<file>, which GitHub
// always sends to the newest release, so every button works without this script. The script adds:
//  - the version, date and file sizes of the latest release (from GitHub's public API),
//  - a highlight on the card for the visitor's computer.
// Nothing about the visitor is stored or sent; the only request is GitHub's public releases API.
(function () {
  var REPO = 'ColbyGallagher/redcolumn';
  var API = 'https://api.github.com/repos/' + REPO + '/releases/latest';
  var CACHE_KEY = 'redcolumn.latestRelease';
  var CACHE_MS = 10 * 60 * 1000;

  var ua = (navigator.userAgent || '').toLowerCase();
  var uaData = navigator.userAgentData;
  var platform = ((uaData && uaData.platform) || navigator.platform || ua || '').toLowerCase();
  var mobile = /android|iphone|ipad|ipod/.test(ua) || (uaData && uaData.mobile === true);

  var os = null;
  if (!mobile) {
    if (/win/.test(platform)) os = 'windows';
    else if (/mac/.test(platform)) os = 'macos';
    else if (/linux|x11|cros/.test(platform)) os = 'linux';
  }

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }
  function all(sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }

  // The file the main button should fetch, given what the browser says about the computer.
  var arm = /arm|aarch64/.test(ua) && !/x86|x64|win64|wow64/.test(ua);
  function pick() {
    if (os === 'windows') return { asset: arm ? 'redcolumn-Setup-arm64.exe' : 'redcolumn-Setup.exe', label: 'Windows' };
    if (os === 'macos') return { asset: 'redcolumn-arm64.dmg', label: 'macOS' };
    if (os === 'linux') return { asset: 'redcolumn-x86_64.AppImage', label: 'Linux' };
    return null;
  }
  var choice = pick();

  function highlight() {
    if (mobile) {
      var m = $('#dl-mobile');
      if (m) m.hidden = false;
    }
    if (!os) return;
    var card = $('.os[data-os="' + os + '"]');
    if (card) {
      card.classList.add('mine');
      var badge = $('.badge', card);
      if (badge) badge.hidden = false;
    }
    var main = $('#dl-main');
    var link = choice && $('li[data-asset="' + choice.asset + '"] a');
    if (main && link) {
      main.textContent = 'Download for ' + choice.label;
      main.href = link.href;
      var li = link.parentNode;
      li.classList.add('mine-file');
    }
  }

  function size(bytes) {
    if (!bytes) return '';
    var mb = bytes / (1024 * 1024);
    return (mb >= 10 ? Math.round(mb) : mb.toFixed(1)) + ' MB';
  }

  function show(release) {
    if (!release || !release.tag_name) return;
    var version = String(release.tag_name).replace(/^v/, '');
    var date = release.published_at ? new Date(release.published_at) : null;
    var when = date && !isNaN(date) ? ' · released ' + date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
    var v = $('#dl-version');
    if (v) v.textContent = version + when;
    var notes = $('#dl-notes');
    if (notes && release.html_url && /^https:\/\/github\.com\//.test(release.html_url)) {
      notes.href = release.html_url;
      notes.textContent = 'Release notes for ' + version;
    }
    var byName = {};
    (release.assets || []).forEach(function (a) {
      byName[a.name] = a;
    });
    all('li[data-asset]').forEach(function (li) {
      var a = byName[li.getAttribute('data-asset')];
      var link = $('a', li);
      var s = $('.size', li);
      if (a && a.browser_download_url && /^https:\/\/github\.com\//.test(a.browser_download_url)) link.href = a.browser_download_url;
      if (a && s) s.textContent = size(a.size);
    });
    // The main button follows the (possibly updated) link.
    var main = $('#dl-main');
    var chosen = choice && $('li[data-asset="' + choice.asset + '"] a');
    if (main && chosen) main.href = chosen.href;
  }

  function cached() {
    try {
      var raw = sessionStorage.getItem(CACHE_KEY);
      var c = raw && JSON.parse(raw);
      if (c && Date.now() - c.at < CACHE_MS) return c.release;
    } catch (e) {
      /* storage off limits: ask GitHub */
    }
    return null;
  }

  function fail() {
    var v = $('#dl-version');
    if (v) v.textContent = 'see the release notes for the current version';
  }

  highlight();
  var hit = cached();
  if (hit) show(hit);
  else if (!window.fetch) fail();
  else {
    fetch(API, { headers: { Accept: 'application/vnd.github+json' }, referrerPolicy: 'no-referrer' })
      .then(function (r) {
        if (!r.ok) throw new Error('status ' + r.status);
        return r.json();
      })
      .then(function (release) {
        try {
          sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), release: release }));
        } catch (e) {
          /* not cached */
        }
        show(release);
      })
      .catch(fail);
  }

  // Chromium only: the CPU is known for sure, so pick the right Windows build.
  if (uaData && uaData.getHighEntropyValues && os === 'windows') {
    uaData.getHighEntropyValues(['architecture']).then(function (h) {
      if (h && h.architecture === 'arm') {
        choice = { asset: 'redcolumn-Setup-arm64.exe', label: 'Windows' };
        all('.mine-file').forEach(function (e) {
          e.classList.remove('mine-file');
        });
        var link = $('li[data-asset="redcolumn-Setup-arm64.exe"] a');
        var main = $('#dl-main');
        if (link && main) {
          main.href = link.href;
          link.parentNode.classList.add('mine-file');
        }
      }
    }, function () {});
  }
})();
