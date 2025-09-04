import { qs } from './utils.js';

// Cache DOM elements
const dom = {
  where: qs('#where'),
  itemsEl: qs('#items'),
  statusEl: qs('#status'),
  listPane: qs('#listPane'),
  queryEl: qs('#query'),
  searchForm: qs('#searchForm'),
  caseSensitiveBtn: qs('#caseSensitiveBtn'),
  clearSearchBtn: qs('#clearSearch'),
  reader: qs('#reader'),
  metaSubject: qs('#metaSubject'),
  metaFrom: qs('#metaFrom'),
  metaTo: qs('#metaTo'),
  metaDate: qs('#metaDate'),
  metaFolder: qs('#metaFolder'),
  metaSize: qs('#metaSize'),
  emptyEl: qs('#empty'),
  controlsEl: qs('#controls'),
  openBlobBtn: qs('#openBlob'),
  treeEl: qs('#tree'),
  attachmentsEl: qs('#attachments'),
  conversationEl: qs('#conversation'),
  convStatusEl: qs('#convStatus'),
  launchEl: qs('#launch'),
  menuBtn: qs('#menuBtn'),
  accountsListEl: qs('#accountsList'),
  closeLaunchBtn: qs('#closeLaunch'),
  // Help overlay
  helpBtn: qs('#helpBtn'),
  helpEl: qs('#help'),
  closeHelpBtn: qs('#closeHelp'),
  helpContentEl: qs('#help .help-content'),
};

export default dom;
