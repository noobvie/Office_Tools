// Applies the site's saved theme before first paint (a classic script in <head>: the
// admin's CSP allows no inline script). Same key and values as the public site.
(function () {
  try {
    var t = localStorage.getItem('ot-theme');
    if (['light', 'dark', 'matrix', 'anime'].indexOf(t) > -1) document.documentElement.setAttribute('data-theme', t);
  } catch (e) { /* storage blocked: the page keeps its static default theme */ }
})();
