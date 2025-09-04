// Central app state; imported and mutated by modules
const state = {
  // Data and selection
  fileMap: new Map(),
  emails: [],
  filtered: [],
  conversations: [],
  conversationMode: true,
  openConversations: new Set(),
  current: null,
  objectUrls: [],

  // Folder tree + labels
  dirTree: null,
  currentFolder: '',
  rootLabel: '',

  // HTTP static mode
  httpRoot: '',
  httpFolder: '',
  httpGroupPaths: null,
  httpIndex: null,

  baseEmails: [],
  searchMode: false,
  searchQuery: '',
  searchOffset: 0,
  searchLimit: 500,
  searchHasMore: false,
  searchLoading: false,
  caseSensitiveSearch: false,
  indexToken: 0,
  MAX_INITIAL: 500,
  RERENDER_BATCH: 50,
  helpLoaded: false,

  // File System Access API
  fsSupported: !!window.showDirectoryPicker,
  currentRootKey: null,
  currentRootHandle: null,
  currentFolderHandle: null,

  // Conversation fetch coordination
  convRunId: 0,
  convAbort: null,
};

export default state;
