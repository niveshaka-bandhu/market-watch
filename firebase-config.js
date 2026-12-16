// Firebase web-app config. Fill these in from:
//   Firebase console -> Project settings -> General -> Your apps -> Web app -> SDK setup and configuration
//
// These values are NOT secrets: they are delivered to every visitor's browser by design.
// Security comes from (1) firestore.rules and (2) restricting the API key to your site
// (see FIREBASE_SETUP.md). While apiKey still says YOUR_API_KEY, the app runs exactly as
// before and loads nothing from Firebase.
const FIREBASE_CONFIG = {
  apiKey: 'YOUR_API_KEY',
  authDomain: 'YOUR_PROJECT_ID.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  appId: 'YOUR_APP_ID'
};
