// Applied before the page paints, so there is no flash of the wrong theme.
(() => {
  let choice = 'auto';
  try { choice = localStorage.getItem('theme') || 'auto'; } catch { /* storage may be unavailable */ }
  if (choice === 'light' || choice === 'dark') document.documentElement.dataset.theme = choice;
})();
