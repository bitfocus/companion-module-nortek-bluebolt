module.exports = [
  function v2_1_0(context, props) {
    let changes = {
      updatedConfig: null,
      updatedSecrets: null,
      updatedActions: [],
      updatedFeedbacks: [],
    };

    const getOptionValue = (option) => {
      if (option && typeof option === "object" && "value" in option) {
        return option.value;
      }

      return option;
    };

    const setOptionValue = (option, value) => {
      if (option && typeof option === "object" && "value" in option) {
        option.value = value;
        return option;
      }

      return value;
    };

    for (const feedback of props.feedbacks) {
      // Each bank had its own feedback, without an option for the bank
      const oldBank = /^bank([123])$/.exec(feedback.feedbackId)?.[1];
      if (oldBank) {
        feedback.feedbackId = "powerStatus";
        feedback.options.bank = { isExpression: false, value: Number(oldBank) };
        changes.updatedFeedbacks.push(feedback);
      } else if (
        feedback.feedbackId === "powerStatus" &&
        feedback.options &&
        feedback.options.bank !== undefined
      ) {
        const bankValue = Number(getOptionValue(feedback.options.bank));
        if (Number.isFinite(bankValue)) {
          feedback.options.bank = setOptionValue(
            feedback.options.bank,
            bankValue,
          );
          changes.updatedFeedbacks.push(feedback);
        }
      }
    }

    return changes;
  },
];
