import type en from '../en/dialogs';
import type { Translation } from '../types';

const dialogs: Translation<typeof en> = {
  openComic: 'Ouvrir une BD',
  comicFiles: 'Comics et PDF',
  addFile: 'Ajouter une BD',
  addFolders: 'Ajouter des dossiers de BD',
  chooseDatabaseFolder: 'Choisir le dossier de la base de données',
  chooseOrganizationFolder: 'Choisir le dossier de la bibliothèque organisée',
  relinkFolder: 'Où se trouve le dossier « {{folder}} » sur cet ordinateur ?',
  exportData: 'Exporter les données',
  importData: 'Importer des données',
  pickAvatar: 'Choisir une photo de profil',
  imageFiles: 'Images',
  databaseRecovery: {
    message: 'Impossible d’ouvrir la base de données de la bibliothèque.',
    rejected: 'Le dossier choisi n’a pas pu être utilisé non plus :',
    retry: 'Réessayer',
    choose: 'Choisir une autre base…',
    quit: 'Quitter',
    createMessage: 'Créer une nouvelle bibliothèque vide ?',
    createDetail: 'Il n’y a pas de base nommée {{fileName}} dans {{directory}}. Une nouvelle bibliothèque vide y sera créée. Aucune base existante n’est déplacée ni supprimée.',
    otherFiles: 'Ce dossier contient d’autres fichiers de base de données, qui ne sont pas ouverts car leur nom diffère : {{files}}',
    create: 'Créer une nouvelle bibliothèque',
    cancel: 'Annuler',
  },
};

export default dialogs;
