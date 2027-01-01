import type en from '../en/common';
import type { Translation } from '../types';

const common: Translation<typeof en> = {
  appName: 'Skeudenn',
  databaseUnavailable:
    'La base de la bibliothèque est inaccessible : rien ne peut être enregistré pour le moment. Vérifiez que son disque ou son partage réseau est disponible ; Skeudenn se reconnecte tout seul.',
  cancel: 'Annuler',
  close: 'Fermer',
  open: 'Ouvrir',
  save: 'Enregistrer',
  loading: 'Chargement…',
  pageOf: 'Page {{page}} / {{total}}',
  coverOf: 'Couverture de {{title}}',
  labelValue: '{{label}} : {{value}}',
  update: {
    available: 'La version {{version}} est disponible.',
    download: 'Télécharger',
  },
  run: {
    start: 'Démarrer',
    stop: 'Arrêter',
    background: 'Exécuter en arrière-plan',
    stopping: 'Arrêt en cours…',
    stopped: 'Arrêté avant la fin : ce qui n’avait pas encore été atteint est resté tel quel.',
    failed: 'L’opération a échoué.',
    counting: 'Comptage…',
    showDetail: 'Afficher le détail',
    hideDetail: 'Masquer le détail',
  },
  sizeUnits: {
    b: 'o',
    kb: 'Ko',
    mb: 'Mo',
    gb: 'Go',
    tb: 'To',
  },
};

export default common;
