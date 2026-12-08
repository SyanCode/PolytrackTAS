# PolyTrack TAS

Script Tampermonkey pour [PolyTrack](https://www.crazygames.com/game/polytrack) (version 0.6.3) :

- **copie les inputs** d'une run : un replay du classement, un fantôme ou ta propre course ;
- **affiche et modifie** ces inputs à la frame près (1 frame = 1 ms) ;
- **rejoue** les inputs exactement, sur la course de ton choix ;
- **améliore une run tout seul** avec un bot ;
- **contrôle le temps** : ralenti, pause, avance image par image, pour construire un TAS.

Testé : le replay du 1er du classement de *Summer 2* (SpeedySebas, 00:15.178), rejoué par le script, finit en **00:15.178** avec un écart de **+00:00.000**.

## Installation

1. Installe l'extension [Tampermonkey](https://www.tampermonkey.net/).
2. Ouvre `polytrack-tas.user.js` (bouton « Raw » sur GitHub) : Tampermonkey propose de l'installer.
3. Ouvre le jeu sur [crazygames.com/game/polytrack](https://www.crazygames.com/game/polytrack) ou [kodub.com/apps/polytrack](https://www.kodub.com/apps/polytrack). Le panneau **PolyTrack TAS** apparaît en haut à droite du jeu.

> Dans Chrome, il faut peut-être activer le « mode développeur » dans `chrome://extensions` pour que Tampermonkey puisse lancer les scripts.

## Le plus simple : le bot 🤖

Le bot améliore une run tout seul, sans que tu aies à jouer frame par frame.

1. Ouvre une piste.
2. Donne-lui une run de départ : termine une course toi-même, ou ouvre le classement de la piste, clique sur un joueur puis **Watch**. La run apparaît dans **Runs capturées**.
3. Reviens sur la piste et clique sur **🤖** à côté de la run.
4. Laisse tourner. Le bot simule des milliers de petites variantes en arrière-plan (appuyer quelques ms plus tôt ou plus tard, ajouter ou retirer un petit coup de volant) et garde chaque version plus rapide. Le panneau affiche le temps de départ, le meilleur temps et le nombre d'essais.
5. Clique **■ Stop**, puis **▶ Jouer le TAS** et appuie sur une touche pour voir la meilleure run.

Il faut rester sur la page pendant que le bot tourne. Plus tu le laisses tourner, plus il trouve : quelques millisecondes à la minute au début, puis de moins en moins.

## Utilisation

### Copier les inputs d'un replay

1. Dans le classement d'une piste, clique sur un joueur puis sur **Watch**.
2. Le replay apparaît dans **Runs capturées** (type `replay`, avec son temps).
3. **Éditer** met les inputs dans l'éditeur. **Code** copie le replay sous forme de code compact, à partager ou à coller plus tard dans **Importer**.

Tes propres courses sont capturées aussi : `run` pour une course terminée, `essai` pour une course abandonnée (restart).

### Format de l'éditeur

Une ligne par changement : la frame, puis les touches tenues à partir de cette frame.

```
0 up                 # 0:00.000
1504 up left         # 0:01.504
1530 up              # 0:01.530
2500 -               # plus rien
```

- touches : `up` `down` `left` `right` `reset`, ou `haut` `bas` `gauche` `droite`, ou `U` `D` `L` `R` `X` ;
- `-` = aucune touche ;
- la frame peut aussi s'écrire `1:02.345` ou `62.345s` ;
- tout ce qui suit `#` est ignoré.

**Vérifier** remet le texte en forme et signale les erreurs. **Décaler** déplace tous les inputs à partir d'une frame (par exemple `1500` et `-3` pour tout avancer de 3 ms).

### Rejouer un TAS

- **▶ Jouer le TAS** : arme la lecture. Appuie sur une touche pour démarrer (ou fais restart si tu avais déjà roulé). Les inputs sont rejoués à la frame exacte, le clavier est ignoré pendant la lecture. À la fin des inputs, tu reprends la main. Le TAS reste armé à chaque restart, jusqu'à **■ Désarmer**.
- **▶ Jouer jusqu'à [frame]** : rejoue jusqu'à cette frame, met le jeu en pause et te rend la main. C'est la méthode pour améliorer un TAS morceau par morceau :
  1. rejoue jusqu'à la frame où tu veux changer quelque chose ;
  2. **tiens les touches voulues** (à la reprise, c'est l'état de ton clavier qui compte), puis avance avec F9 ou reprends avec F8 ;
  3. ta course complète (TAS + ce que tu as joué) apparaît dans **Runs capturées** : **Éditer**, corrige, recommence.

### Contrôle du temps

| Touche | Action |
|---|---|
| F8 | pause / reprise |
| F9 | avancer d'1 frame (Maj : 10, Ctrl : 100) |
| F7 | changer la vitesse (x1, x0.5, x0.25, x0.1, x0.05) |
| F4 | réduire / afficher le panneau |

En pause, une touche pressée s'applique exactement à la frame affichée dans le panneau.

### Sauvegardes

Le contenu de l'éditeur et les captures sont gardés dans le navigateur. **Sauvegardes** permet de nommer et recharger plusieurs TAS.

## Classement

Une course où le TAS a servi (lecture, pause, ralenti ou avance image par image) **n'est jamais envoyée au classement** : le script bloque la requête et le jeu affiche une erreur de connexion. L'option « Ne jamais envoyer mes temps au classement » bloque aussi l'envoi de tes courses normales.

## Comment ça marche

Le jeu calcule la physique dans un Web Worker, à 1000 frames par seconde. Un replay y est stocké sous forme de 5 listes (haut, droite, bas, gauche, reset) des frames où la touche change d'état, compressées puis encodées en base64.

- **Capture** : le script lit les replays que le jeu envoie au worker, et reconstruit tes courses à partir des états que le worker renvoie, avec la même règle que le jeu.
- **Temps et lecture** : le script remplace le worker par une copie qui charge le vrai code du jeu, mais dont l'horloge (`performance.now`) est contrôlée. Pour rejouer, il fige l'horloge, envoie chaque input au moment où la simulation est exactement à la bonne frame, puis avance l'horloge jusqu'au changement suivant.
- **Mode secours** : si le worker modifié ne peut pas être créé, le replay est donné directement au jeu comme celui d'un fantôme. Lecture exacte, mais sans pause, ralenti ni reprise en main. Si le jeu ne se charge plus avec le script, coche « Désactiver le contrôle du temps » et recharge la page.

Le script dépend du code de la version 0.6.3 et peut cesser de fonctionner après une mise à jour du jeu.

Dans la console du jeu, `polytrackTAS` donne accès aux fonctions de décodage et d'encodage des replays.
