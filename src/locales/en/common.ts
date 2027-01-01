// Words and formats shared across the app: generic actions, units.
export default {
  appName: 'Skeudenn',
  databaseUnavailable:
    'The library database can’t be reached: nothing can be saved for now. Check that its drive or network share is available; Skeudenn reconnects on its own.',
  cancel: 'Cancel',
  close: 'Close',
  open: 'Open',
  save: 'Save',
  loading: 'Loading…',
  pageOf: 'Page {{page}} / {{total}}',
  coverOf: 'Cover of {{title}}',
  // A label and its value ("Writer: …"); French puts a space before the colon.
  labelValue: '{{label}}: {{value}}',
  update: {
    available: 'Version {{version}} is available.',
    download: 'Download',
  },
  run: {
    start: 'Start',
    stop: 'Stop',
    background: 'Run in the background',
    stopping: 'Stopping…',
    stopped: 'Stopped before the end: what had not been reached yet was left as it was.',
    failed: 'The operation failed.',
    counting: 'Counting…',
    showDetail: 'Show the details',
    hideDetail: 'Hide the details',
  },
  sizeUnits: {
    b: 'B',
    kb: 'KB',
    mb: 'MB',
    gb: 'GB',
    tb: 'TB',
  },
};
