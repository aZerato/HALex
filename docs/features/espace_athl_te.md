# Feature Spec : Application Athlète (`web-athlete`)

## 1. Objectif & Ergonomie
Application Web Progressive (PWA) pensée **Mobile-First**. L'athlète doit pouvoir consulter sa séance en 5 secondes avant de partir courir et saisir son ressenti en moins de 30 secondes après l'effort.

---

## 2. Fonctionnalités Clés

### A. Vue Calendrier & Programmation
* **Vue Semaine / Jour :** Affichage clair de la séance du jour, des séances passées et de la semaine en cours (les semaines futures peuvent être masquées ou verrouillées selon le choix du coach).
* **Indicateur de Phase :** Bandeau visuel indiquant le cycle actuel (ex. *Phase : Développement VMA*, *Affûtage*, *Réhabilitation Tendon d'Achille*).
* **Détail d'une séance :**
  * **Course à pied :** Échauffement, corps de séance (blocs d'allure, temps/distance, zones FC/puissance), retour au calme.
  * **Musculation / Renfo :** Liste des exercices, séries, répétitions, tempo, charge cible (% 1RM ou RPE cible), temps de repos.

### B. Suivi Biométrique Quotidien (Check-in Matinal)
Saisie rapide le matin au réveil (ou synchronisation future via webhooks Garmin/Apple Health/Intervals.icu) :
* **VFC (Variabilité de la Fréquence Cardiaque / HRV) :** Valeur en ms (RMSSD) + tendance visuelle sur 7 jours.
* **FC Repos :** Pulsations par minute.
* **Qualité du sommeil & Fatigue générale :** Curseurs simples de 1 à 5.
* **Douleur / Gêne physique :** Sélecteur rapide (Aucune / Légère / Modérée / Vive) avec localisation corporelle.

### C. Retours de Séance (Avant / Pendant / Après)
1. **Avant la séance (Readiness) :**
   * État de forme perçu avant de démarrer (*Frais*, *Normal*, *Lourd*).
   * Possibilité de signaler une gêne de dernière minute avant l'effort.
2. **Pendant la séance (Optionnel / Post-séance immédiat) :**
   * Saisie des chronos/allures réalisés sur les fractions clés ou charges soulevées.
   * Note rapide par bloc (ex. *"Douleur apparue au 4ème 400m"*).
3. **Après la séance (Debriefing) :**
   * **RPE (Rate of Perceived Exertion) :** Échelle de 1 à 10 (calcul automatique de la charge interne : $\text{Charge} = \text{RPE} \times \text{Durée}$).
   * **Commentaire libre :** Champ texte ou dictée vocale (Web Speech API) pour décrire les sensations.

### D. Espace Blessures & Alertes
* **Déclaration d'incident :** Bouton d'alerte rapide *"Signaler une douleur"*.
* **Questionnaire guidé :** Localisation (pied, mollet, genou, ischio, etc.), moment d'apparition (à froid, à chaud, après la séance, la nuit), intensité (EVA 0-10).
* Cet événement déclenche une notification prioritaire chez le coach et active le mode "Prudence" sur le profil de l'athlète pour l'agent IA.