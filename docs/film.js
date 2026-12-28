const film = document.querySelector('#film');
const start = document.querySelector('#start');
const chapters = document.querySelector('nav');
const buttons = [...chapters.querySelectorAll('button')];
const notice = document.querySelector('#notice');

function highlight() {
  const active = buttons.filter(button => Number(button.dataset.time) <= film.currentTime).pop();
  for (const button of buttons) {
    if (button === active) button.setAttribute('aria-current', 'time');
    else button.removeAttribute('aria-current');
  }
}

function showControls() {
  start.hidden = true;
  film.controls = true;
  film.tabIndex = 0;
}

async function playAt(seconds) {
  showControls();
  if (seconds !== undefined) film.currentTime = seconds;
  try {
    await film.play();
  } catch (error) {
    if (error.name !== 'AbortError') notice.hidden = false;
  }
}

function showError() {
  showControls();
  notice.hidden = false;
}

start.addEventListener('click', () => {
  playAt();
  film.focus({preventScroll: true});
});
for (const button of buttons) {
  button.addEventListener('click', () => playAt(Number(button.dataset.time)));
}
film.addEventListener('timeupdate', highlight);
film.addEventListener('seeked', highlight);
film.addEventListener('playing', () => { notice.hidden = true; });
film.addEventListener('error', showError);
if (film.error) showError();
else {
  film.controls = false;
  film.tabIndex = -1;
  start.hidden = false;
  chapters.hidden = false;
  highlight();
}
