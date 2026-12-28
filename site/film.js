// The button on the still picture of the film. Without this script, the film has the controls of
// the browser from the start.
const video = document.querySelector('.film video');
const button = document.querySelector('.film button');
video.controls = false;
button.hidden = false;
button.addEventListener('click', () => {
  video.controls = true;
  button.hidden = true;
  video.focus();
  video.play().catch(() => { /* the controls are there */ });
});
