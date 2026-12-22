# Oukcé

Un jeu pour apprendre à situer les communes de son coin sur la carte.

- `index.html` : le jeu ; `kc.js` : comptes, synchronisation, sauvegarde, installation ; `sw.js` : jeu sans réseau.
- `kc-config.js` : adresse et clé publique du projet Supabase (la clé publique est faite pour être dans la page).
- `supabase/setup.sql` : tables et règles d’accès de la base.

Sources des données : communes © IGN, Insee ; fond de carte © IGN (BD CARTO, ombrage) ; bourgs et temps de trajet © les contributeurs d’OpenStreetMap (ODbL), temps calculés avec OSRM. Polices Fredoka, Nunito et Overpass sous licence SIL OFL 1.1.
