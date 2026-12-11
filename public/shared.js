// Public share page: copy the shared text. Works without login and stores nothing.
const copyButton = document.querySelector('#copy-shared');
copyButton?.addEventListener('click', async () => {
  const pre = document.querySelector('#shared-text');
  try { await navigator.clipboard.writeText(pre.textContent); copyButton.textContent = '已复制'; }
  catch {
    const range = document.createRange(); range.selectNodeContents(pre);
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    copyButton.textContent = '已选中';
  }
  setTimeout(() => { copyButton.textContent = '复制'; }, 2000);
});
