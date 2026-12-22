if vim.g.loaded_intro ~= nil then
  return {}
end
vim.g.loaded_intro = true

---Check if the intro message is disabled by user
---@return boolean
local function intro_disabled()
  return vim.go.shortmess:find('I', 1, true) ~= nil
end

---Disable builtin intro message
---@return nil
local function disable_intro()
  local eventignore = vim.go.eventignore
  vim.opt.eventignore:append('OptionSet')
  vim.opt.shortmess:append('I')
  vim.go.eventignore = eventignore
end

---@return boolean
local function should_show_intro()
  return vim.g.has_ui and vim.fn.argc(-1) == 0 and not intro_disabled()
end

if not should_show_intro() then
  disable_intro()
  return {}
end

-- Set eventignore to avoid triggering plugin lazy-loading handlers
local eventignore = vim.go.eventignore
vim.go.eventignore = 'all'

local buf ---@type integer?
local ns = vim.api.nvim_create_namespace('NvimIntro')

---Clear the intro decorations without changing buffer contents
---@return nil
local function clear_intro()
  if buf and vim.api.nvim_buf_is_valid(buf) then
    vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  end
end

local groupid = vim.api.nvim_create_augroup('my.intro', {})

vim.api.nvim_create_autocmd('UIEnter', {
  group = groupid,
  once = true,
  desc = 'Show the intro message on entering the UI.',
  callback = function()
    local intro_buf = vim.api.nvim_get_current_buf()
    if
      not should_show_intro()
      or vim.bo[intro_buf].buftype ~= ''
      or vim.api.nvim_buf_line_count(intro_buf) ~= 1
      or vim.api.nvim_buf_get_lines(intro_buf, 0, 1, false)[1] ~= ''
    then
      disable_intro()
      return
    end
    disable_intro()

    ---@class my.intro.chunk
    ---@field text string
    ---@field hl string

    ---@class my.intro.line
    ---@field chunks my.intro.chunk[]
    ---@field width integer?

    ---Lines of text and highlight groups to display as intro message
    ---@type my.intro.line[]
    local lines = {
      {
        chunks = {
          {
            text = string.format(
              'Neovim :: %s',
              vim.go.termguicolors and 'M Λ C R O' or 'M A C R O'
            ),
            hl = 'Normal',
          },
        },
      },
      {
        chunks = {
          { text = 'Editing made simple', hl = 'NonText' },
        },
      },
      { chunks = {} },
      {
        chunks = (function()
          math.randomseed()
          local random_num = math.random()
          if random_num < 1 / 3 then
            return {
              {
                text = vim.fn.keytrans(vim.g.mapleader or '\\'),
                hl = 'NonText',
              },
              { text = ' to start', hl = 'Normal' },
            }
          end
          if random_num < 2 / 3 then
            return {
              { text = ':h', hl = 'NonText' },
              { text = ' for help', hl = 'Normal' },
            }
          end
          return {
            { text = ':qa', hl = 'NonText' },
            { text = ' to quit', hl = 'Normal' },
          }
        end)(),
      },
    }

    local width = 0
    for _, line in ipairs(lines) do
      line.width = 0
      for _, chunk in ipairs(line.chunks) do
        line.width = line.width + vim.fn.strdisplaywidth(chunk.text)
      end
      width = math.max(width, line.width)
    end

    local win = vim.api.nvim_get_current_win()
    local win_width = vim.api.nvim_win_get_width(win)
    local row = math.floor((vim.api.nvim_win_get_height(win) - #lines) / 2)
    local col = math.floor((win_width - width) / 2)
    if row < 2 or col < 2 then
      return
    end

    ---@type [string, string][][]
    local virt_lines = {}
    for _ = 1, row - 1 do
      virt_lines[#virt_lines + 1] = {}
    end
    for _, line in ipairs(lines) do
      local offset = math.floor((win_width - line.width) / 2)
      local chunks = { { string.rep(' ', offset), 'Normal' } }
      for _, chunk in ipairs(line.chunks) do
        chunks[#chunks + 1] = { chunk.text, chunk.hl }
      end
      virt_lines[#virt_lines + 1] = chunks
    end

    -- Virtual lines above the first buffer line are outside the viewport.
    buf = intro_buf
    vim.api.nvim_buf_set_extmark(buf, ns, 0, 0, {
      virt_lines = virt_lines,
      virt_lines_leftcol = true,
    })
  end,
})

vim.api.nvim_create_autocmd({
  'BufAdd',
  'BufReadPre',
  'CursorMoved',
  'InsertEnter',
  'SessionLoadPost',
  'StdinReadPre',
  'TermEnter',
  'TermOpen',
  'TextChanged',
  'VimResized',
  'WinEnter',
}, {
  once = true,
  group = groupid,
  desc = 'Clear the intro on user action.',
  callback = function()
    disable_intro()
    clear_intro()
  end,
})

vim.api.nvim_create_autocmd('OptionSet', {
  once = true,
  group = groupid,
  pattern = 'modified',
  desc = 'Clear the intro on user action.',
  callback = function()
    disable_intro()
    clear_intro()
  end,
})

vim.api.nvim_create_autocmd('OptionSet', {
  group = groupid,
  pattern = 'shortmess',
  desc = 'Clear the intro if intro message is disabled by user.',
  callback = function()
    if intro_disabled() then
      clear_intro()
      return true
    end
  end,
})

-- Restore &eventignore before exit
vim.go.eventignore = eventignore

return {}
