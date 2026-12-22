const $ = id => document.getElementById(id);
const batches = (progress, page) => progress.batches[page] || 0; // replies with posts in them
const done = {
  home: progress => batches(progress, 'home') >= 2,
  search: progress => batches(progress, 'search') >= 2,
  labelled: progress => Object.keys(progress.marked).length > 0,
  post: progress => batches(progress, 'post') >= 1,
  account: progress => progress.profiles > 0,
  media: progress => batches(progress, 'profile/media') >= 1,
};

function show(progress) {
  if (!progress) return;
  for (const step of document.querySelectorAll('[data-step]')) step.classList.toggle('done', done[step.dataset.step](progress));
  $('count').textContent = progress.replies ? `Replies from X read: ${progress.replies}. Pictures X marks: ${Object.keys(progress.marked).length}.` : '';
  $('careful').hidden = !progress.careful;
  $('notice').hidden = progress.hook !== false;
  $('notice').textContent = 'You are not signed in to X in this Chrome. Sign in as you normally do, then reload X. The test does nothing until then.';
}
chrome.storage.session.get('progress').then(data => show(data.progress));
chrome.storage.session.onChanged.addListener(changes => show(changes.progress?.newValue));
// Keeps the background awake, and with it the count.
setInterval(() => chrome.runtime.sendMessage({ awake: true }).catch(() => {}), 20000);

// "given" until everything has reached this PC's receiver, then "delivered".
function showAnswer(answer) {
  if (!answer) return;
  const delivered = answer === 'delivered';
  $('finish').hidden = true;
  $('done').hidden = false;
  $('result').textContent = delivered ? 'Saved. Thank you!' : 'Not saved yet';
  $('next').textContent = delivered ? 'You can remove this test now.'
    : 'Leave this test installed and Chrome open, and tell Claude you are done. This changes by itself once the results are saved.';
  $('remove').hidden = !delivered;
}
async function finish(worked) {
  for (const button of document.querySelectorAll('#finish button')) button.disabled = true;
  await chrome.runtime.sendMessage({ finish: { worked, remark: $('remark').value } }).catch(() => {});
  showAnswer((await chrome.storage.local.get('answer')).answer);
}
chrome.storage.local.get('answer').then(({ answer }) => showAnswer(answer));
chrome.storage.local.onChanged.addListener(({ answer }) => { if (answer?.newValue === 'delivered') showAnswer('delivered'); });
$('yes').addEventListener('click', () => finish(true));
$('no').addEventListener('click', () => finish(false));
$('remove').addEventListener('click', () => chrome.management.uninstallSelf({ showConfirmDialog: false }).catch(() => {}));
