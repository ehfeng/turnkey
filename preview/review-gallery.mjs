import {mountReviewPanorama} from './review-panorama.mjs';
import {addDialogShortcut} from './keyboard-hints.mjs';

export function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

export function button(text, click, className) {
  const node = element('button', text);
  node.type = 'button';
  node.onclick = click;
  if (className) node.className = className;
  return node;
}

export function field(label) {
  const input = element('select');
  const wrapper = element('label');
  wrapper.append(element('span', label), input);
  return {wrapper, input};
}

export function setOptions(select, options, value) {
  select.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
  select.value = value;
}

export function createReviewGallery({host, stage, revisionId, stamp, fileUrl, onCollectionChange}) {
  const section = element('section');
  section.className = 'tk-evidence-section';
  section.setAttribute('aria-label', 'Photos & previews');
  const collection = field('Preview collection');
  setOptions(collection.input, [['room', 'Current view'], ['all', 'All house previews']], 'room');
  collection.input.onchange = () => onCollectionChange(collection.input.value);
  const previews = field('Jump to preview');
  previews.input.onchange = () => {
    selectedFile = previews.input.value;
    render();
  };
  const filters = element('div');
  filters.className = 'tk-evidence-filters';
  filters.append(collection.wrapper, previews.wrapper);

  const dialog = element('dialog');
  dialog.className = 'tk-review-photo-dialog';
  const dialogHeader = element('header');
  const dialogTitle = element('h2');
  const close = button('Close', () => dialog.close());
  addDialogShortcut(dialog, close, 'review.photo-close');
  close.autofocus = true;
  dialogHeader.append(dialogTitle, close);
  const dialogFigure = element('figure');
  const dialogImage = element('img');
  const dialogCaption = element('figcaption');
  dialogFigure.append(dialogImage, dialogCaption);
  dialog.append(dialogHeader, dialogFigure);
  dialog.addEventListener('close', () => {
    dialogImage.removeAttribute('src');
    if (enlarge.getClientRects().length) enlarge.focus({preventScroll: true});
  });
  host.append(dialog);

  const figure = element('figure');
  figure.className = 'tk-evidence-figure';
  const frame = element('div');
  frame.className = 'tk-evidence-image-frame';
  const photo = element('img');
  const error = element('output');
  photo.onerror = () => {
    photo.hidden = true;
    error.textContent = 'This image is unavailable.';
    enlarge.hidden = true;
  };
  frame.append(photo, error);
  const caption = element('figcaption');
  const enlarge = button('Enlarge photo', () => {
    dialogTitle.textContent = display.title;
    dialog.setAttribute('aria-label', display.title);
    dialogImage.alt = display.title;
    dialogImage.src = display.src;
    setCaption(dialogCaption, false);
    dialog.showModal();
  });
  enlarge.setAttribute('aria-haspopup', 'dialog');
  figure.append(frame, enlarge, caption);

  const feedback = element('output');
  const empty = element('p', 'No public images for this view.');
  empty.className = 'tk-evidence-empty';
  const panorama = element('div');
  panorama.className = 'tk-evidence-panorama';
  const mediaActions = element('div');
  mediaActions.className = 'tk-evidence-media-actions';
  const capture = button('Capture current view', () => {
    try {
      captured = {src: stage.capture().dataUrl, title: 'Current design', source: revisionId.slice(0, 8)};
      mode = 'capture';
      render();
      back.focus();
    } catch {
      feedback.textContent = 'Couldn’t capture the current view.';
    }
  });
  const openPanorama = button('Open panorama', () => {
    mode = 'panorama';
    render();
    back.focus();
  });
  const back = button('Back to photos', () => {
    const origin = mode === 'capture' ? capture : openPanorama;
    mode = 'photos';
    render();
    origin.focus();
  });
  mediaActions.append(capture, openPanorama);
  section.append(filters, back, feedback, figure, empty, mediaActions, panorama);

  let photos = [], selectedFile = '', study, captured, display, stopPanorama, context, options = '';
  let mode = 'photos';

  function setCaption(target, showTitle) {
    target.replaceChildren();
    if (showTitle) target.append(element('strong', display.title));
    if (display.caption) target.append(element('p', display.caption));
    target.append(element('small', display.source));
  }

  function showPhoto(row) {
    if (!row) return;
    display = row;
    setCaption(caption, true);
    photo.alt = row.title;
    if (photo.getAttribute('src') === row.src) return;
    photo.hidden = enlarge.hidden = false;
    error.textContent = '';
    photo.src = row.src;
  }

  function render() {
    const isGallery = mode === 'photos';
    filters.hidden = !isGallery;
    capture.hidden = !isGallery || !context.canCapture;
    openPanorama.hidden = !isGallery || !study;
    if (study) openPanorama.textContent = study.title;
    back.hidden = isGallery;
    previews.wrapper.hidden = !isGallery || !photos.length;
    empty.hidden = !isGallery || Boolean(photos.length);
    figure.hidden = mode === 'panorama' || (isGallery && !photos.length);
    panorama.hidden = mode !== 'panorama';
    if (panorama.hidden || section.hidden) {
      stopPanorama?.();
      stopPanorama = undefined;
      panorama.replaceChildren();
    } else if (!stopPanorama) {
      panorama.append(element('small', 'Archived finish studies · '+stamp));
      stopPanorama = mountReviewPanorama(panorama, study.views, fileUrl);
    }
    if (mode === 'capture') showPhoto(captured);
    if (isGallery) showPhoto(photos.find(row => row.file === selectedFile));
    enlarge.hidden = figure.hidden || Boolean(error.textContent);
    mediaActions.hidden = capture.hidden && openPanorama.hidden;
  }

  function refresh({visible, scope, view, comparison, collection: collectionScope, rows, panorama: nextStudy}) {
    if (context?.scope !== scope || context?.view !== view || context?.collection !== collectionScope) {
      selectedFile = '';
      captured = undefined;
      mode = 'photos';
      feedback.textContent = '';
    }
    context = {scope, view, collection: collectionScope, canCapture: !comparison && view !== 'plan' && !scope.startsWith('wall/') && Boolean(stage.capture)};
    study = nextStudy;
    if (mode === 'panorama' && !study || mode === 'capture' && !context.canCapture) mode = 'photos';
    section.hidden = !visible;
    collection.input.value = collectionScope;
    if (visible) {
      photos = rows.flatMap(row => {
        try {
          return [{...row, src: fileUrl(row.file), source: (row.kind === 'original' ? 'Original photo' : 'Archived design study')+' · '+stamp}];
        } catch { return []; }
      });
      if (!photos.some(row => row.file === selectedFile)) selectedFile = photos[0]?.file ?? '';
      const nextOptions = photos.map(row => [row.file, row.title]);
      const optionsKey = JSON.stringify(nextOptions);
      if (options !== optionsKey) {
        setOptions(previews.input, nextOptions, selectedFile);
        options = optionsKey;
      } else previews.input.value = selectedFile;
    }
    render();
  }

  return {section, refresh, dispose() { stopPanorama?.(); dialog.remove(); }};
}
