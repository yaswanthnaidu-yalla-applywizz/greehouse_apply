export const task1ApplyHiddenForm = {
  provenance: 'synthetic',
  html: `
    <main>
      <button type="button" id="apply">Apply</button>
      <form id="application" hidden>
        <label for="name">Name</label>
        <input id="name" name="name" required>
      </form>
      <script>
        document.querySelector('#apply').addEventListener('click', () => {
          document.querySelector('#application').hidden = false;
        });
      </script>
    </main>
  `,
} as const;

export const task1ConditionalRequiredField = {
  provenance: 'synthetic',
  html: `
    <form id="application">
      <fieldset>
        <legend>Do you need sponsorship?</legend>
        <label><input type="radio" name="sponsorship" value="yes"> Yes</label>
        <label><input type="radio" name="sponsorship" value="no"> No</label>
      </fieldset>
      <div id="follow-up" hidden>
        <label for="details">Explain your sponsorship needs</label>
        <textarea id="details" name="details" required aria-required="true"></textarea>
      </div>
      <script>
        document.querySelectorAll('[name="sponsorship"]').forEach((choice) => {
          choice.addEventListener('change', () => {
            document.querySelector('#follow-up').hidden = choice.value !== 'yes';
          });
        });
      </script>
    </form>
  `,
} as const;
