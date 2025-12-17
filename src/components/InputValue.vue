<template>
  <div class='block'>
    <div class='row'>
      <div class='col'>{{ label }}</div>
      <div class='col'>
        <input type='number' :step='step' v-model='inputValue' @focus="selectAll" autocomplete="off" autocorrect="off"
          autocapitalize="off" spellcheck="false">
      </div>
      <help-icon @show='helpVisible = !helpVisible' :class='{ open: helpVisible }'></help-icon>
    </div>
    <div class='row help' v-if='helpVisible'>
      <slot></slot>
    </div>
  </div>
</template>
<script lang="ts">
import { defineComponent, type PropType } from 'vue';
import HelpIcon from './HelpIcon.vue';

export default defineComponent({
  components: {
    HelpIcon
  },
  props: {
    label: { type: String as PropType<string>, default: '' },
    modelValue: { type: Number as PropType<number>, required: true },
    step: {
      default: '0.1',
      type: String as PropType<string>
    },
  },
  emits: ['update:modelValue'],
  methods: {
    selectAll(e: FocusEvent) {
      const target = e.target as HTMLInputElement;
      target.select();
    }
  },
  data() {
    return {
      helpVisible: false as boolean,
      inputValue: this.modelValue as number
    }
  },
  watch: {
    inputValue(newValue: number | string) {
      const v = typeof newValue === 'string' ? parseFloat(newValue) : newValue;
      this.$emit('update:modelValue', v);
    },
    modelValue(newValue: number) {
      this.inputValue = newValue;
    }
  }
});
</script>
<style lang="stylus">
primary-text = white;

help-background = #004499;

.block {
  .row {
    display: flex;
    flex-direction: row;
    margin-top: 1px;
  }
  .col {
    flex: 1;
  }
  a.help-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    align-self: stretch;
    width: 25px;
    margin-right: -7px;
    svg {
      fill: secondary-text;
    }
    &.open {
      background: help-background;
      svg {
        fill: primary-text;
      }
    }
  }
  .row.help {
    margin-top: 0;
    background: help-background;
    padding: 8px;
    margin: 0 -7px;
  }
  input[type='text'],
  input[type='number'] {
    background: transparent;
    color: primary-text;
    border: 1px solid transparent;
    padding: 7px;
    font-size: 16px;
    width: 100%;
    margin-left: 7px;
    &:focus {
      outline-offset: 0;
      outline: none;
      border: 1px dashed;
      background: #13294f;
    }
    &:invalid {
      box-shadow:none;
    }
  }
}
</style>